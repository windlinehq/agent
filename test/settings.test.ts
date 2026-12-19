import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelInfo, SettingValue, SettingsItem, SettingsSnapshot } from "@windline/sdk";
import { AgentSettings } from "../src/settings.js";
import { controlledInference, createSession, inference, model, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

function currentSettings(agent: unknown): AgentSettings {
  return (agent as { runtimeSettings: AgentSettings }).runtimeSettings;
}

function discoveryInputValue(value: {
  enabled: boolean;
  defaultLimit: number;
  maxLimit: number;
  maxResultTokens: number;
  alwaysExpose: string[];
  alwaysDefer: string[];
}): SettingValue {
  return { ...value, alwaysExpose: value.alwaysExpose.join("\n"), alwaysDefer: value.alwaysDefer.join("\n") };
}

function findInput(snapshot: SettingsSnapshot, id: string): Extract<SettingsItem, { kind: "input" }> {
  const visit = (items: SettingsItem[]): Extract<SettingsItem, { kind: "input" }> | undefined => {
    for (const item of items) {
      if (item.kind === "input" && item.id === id) return item;
      if (item.kind === "group") {
        const nested = visit(item.items);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  const item = visit(snapshot.items);
  if (!item) throw new Error(`Missing settings input ${id}.`);
  return item;
}

function userSettingsGrants(): string[] {
  return [
    "agent.projects.read",
    "agent.projects.write",
    "agent.sessions.create",
    "agent.sessions.*",
    "inference.run",
    "settings.providers.windline-agent.read",
    "settings.providers.windline-agent.write",
  ];
}

const settingsOnlyGrants = [
  "settings.providers.windline-agent.read",
  "settings.providers.windline-agent.write",
];

const principalGrants = {
  "plugin:windline-agent": [
    "agent.sessions.create",
    "inference.models.read",
    "inference.run",
    "inference.providers.test-inference.run",
  ],
};

const initialModel = {
  provider: model.provider,
  id: model.model,
  label: "Startup model",
  supportsTools: true,
} satisfies ModelInfo;
const alternateModel = {
  ...initialModel,
  id: "alternate-model",
  label: "Alternate model",
} satisfies ModelInfo;

function settingsInference(requests: unknown[]) {
  const provider = inference(async (_call, request) => {
    requests.push(request);
    return { reason: "stop", text: "done" };
  });
  return {
    ...provider,
    async listModels() {
      return [
        initialModel, alternateModel,
        { ...initialModel, id: "private-model", metadata: { hidden: true } },
        { ...initialModel, id: "internal-model", metadata: { visibility: "hide" as const } },
      ];
    },
  };
}

test("persists automatic titles and the selected utility model independently of the chat model", async () => {
  const requests: unknown[] = [];
  await withAgent(async ({ agent, reopenAgent }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    if (!opened.ok) throw new Error(opened.code);
    let { snapshot } = opened;
    expect(findInput(snapshot, "utilityModelEnabled").default).toBe(false);
    const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, ...ownerProof });
    const selected = { provider: model.provider, model: alternateModel.id };
    for (const [inputId, value] of [
      ["utilityModel", { provider: model.provider }],
      ["utilityModel", selected],
      ["utilityModelEnabled", true],
    ] as const) {
      const result = await settings.change(surface, { ...proof(), inputId, value, mode: "configured", op: "set" });
      if (!result.ok) throw new Error(result.code);
      snapshot = result.snapshot;
    }
    expect((await settings.save(surface, proof())).ok).toBe(true);
    const restarted = await reopenAgent();
    expect(currentSettings(restarted).current()).toMatchObject({ utilityModel: selected, utilityModelEnabled: true });
    const scope = restarted.scope();
    const { session } = await createSession(scope);
    await (await send(scope, session.id, [{ type: "text", text: "A new chat" }])).done;
    expect(requests).toHaveLength(2);
    expect(requests).toContainEqual(expect.objectContaining({ model: alternateModel.id }));
    expect((await scope.getSession(surface, session.id, ownerProof))?.title).toBe("done");
  }, { [model.provider]: settingsInference(requests) }, {
    userGrants: { "owner-user": userSettingsGrants() }, principalGrants,
  });
});

test("saves the default model and clear falls back to startup config", async () => {
  const requests: unknown[] = [];
  await withAgent(async ({ agent, scope, reopenAgent }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.snapshot.items.some(item => item.id === "settingsLifetime")).toBe(false);
    const initial = findInput(opened.snapshot, "defaultModel");
    expect(initial.mode).toBe("configured");
    expect(initial.default).toEqual({ provider: model.provider, model: model.model } as SettingValue);
    const providerField = initial.type === "object" ? initial.fields.find(({ id }) => id === "provider") : undefined;
    const modelField = initial.type === "object" ? initial.fields.find(({ id }) => id === "model") : undefined;
    expect(providerField?.type === "select" && providerField.options.map(({ value }) => value)).toContain(model.provider);
    expect(modelField?.type === "select" && modelField.options.map(({ value }) => value).sort())
      .toEqual([initialModel.id, alternateModel.id].sort());

    const changed = await settings.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "defaultModel",
      mode: "configured",
      op: "set",
      value: { provider: model.provider, model: alternateModel.id },
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.snapshot.dirty).toEqual(["defaultModel"]);
    const saved = await settings.save(surface, {
      sessionId: changed.snapshot.sessionId,
      revision: changed.snapshot.revision,
      delegation: ownerProof.delegation,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    const { session } = await createSession(scope, { selectedModel: null });
    const run = await send(scope, session.id, [{ type: "text", text: "use the saved model" }]);
    await run.done;
    expect((requests[0] as { model: string }).model).toBe(alternateModel.id);

    const restarted = await reopenAgent();
    const restartedSettings = restarted.settingsScope();
    const persisted = await restartedSettings.open(surface, ownerProof);
    expect(persisted.ok).toBe(true);
    if (!persisted.ok) return;
    expect(findInput(persisted.snapshot, "defaultModel").value).toEqual({ provider: model.provider, model: alternateModel.id });

    const cleared = await restartedSettings.change(surface, {
      sessionId: persisted.snapshot.sessionId,
      revision: persisted.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "defaultModel",
      mode: "configured",
      op: "clear",
    });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    const reset = await restartedSettings.save(surface, {
      sessionId: cleared.snapshot.sessionId,
      revision: cleared.snapshot.revision,
      delegation: ownerProof.delegation,
    });
    expect(reset.ok).toBe(true);
    const next = await send(restarted.scope(), session.id, [{ type: "text", text: "use startup fallback" }]);
    await next.done;
    expect((requests[1] as { model: string }).model).toBe(model.model);
    await restartedSettings.close(surface, { sessionId: persisted.snapshot.sessionId, delegation: ownerProof.delegation });
  }, { [model.provider]: settingsInference(requests) }, {
    config: { defaultModel: { provider: model.provider, model: model.model } },
    userGrants: { "owner-user": userSettingsGrants() },
    principalGrants,
  });
});

test("lets users choose a model provider first and blocks saving until a model is selected", async () => {
  const otherProvider = "other-inference";
  await withAgent(async ({ agent }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const providerOnly = await settings.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "defaultModel",
      mode: "configured",
      op: "set",
      value: { provider: otherProvider },
    });
    expect(providerOnly.ok).toBe(true);
    if (!providerOnly.ok) return;
    expect(findInput(providerOnly.snapshot, "defaultModel").value).toEqual({ provider: otherProvider });
    expect(providerOnly.snapshot.issues).toContainEqual(expect.objectContaining({
      inputId: "defaultModel",
      message: "Choose a provider and model.",
    }));
    const modelField = findInput(providerOnly.snapshot, "defaultModel");
    const modelOptions = modelField.type === "object" ? modelField.fields.find(({ id }) => id === "model") : undefined;
    expect(modelOptions?.type === "select" && modelOptions.options.map(({ value }) => value)).toContain(alternateModel.id);

    const blocked = await settings.save(surface, {
      sessionId: providerOnly.snapshot.sessionId,
      revision: providerOnly.snapshot.revision,
      delegation: ownerProof.delegation,
    });
    expect(blocked).toMatchObject({ ok: false, code: "INVALID" });
    if (!blocked.ok && "snapshot" in blocked) expect(blocked.snapshot.issues).toContainEqual(expect.objectContaining({
      inputId: "defaultModel",
      message: "Choose a provider and model.",
    }));

    const completed = await settings.change(surface, {
      sessionId: providerOnly.snapshot.sessionId,
      revision: providerOnly.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "defaultModel",
      mode: "configured",
      op: "set",
      value: { provider: otherProvider, model: alternateModel.id },
    });
    expect(completed.ok).toBe(true);
    if (!completed.ok) return;
    const saved = await settings.save(surface, {
      sessionId: completed.snapshot.sessionId,
      revision: completed.snapshot.revision,
      delegation: ownerProof.delegation,
    });
    expect(saved.ok).toBe(true);
    await settings.close(surface, { sessionId: opened.snapshot.sessionId, delegation: ownerProof.delegation });
  }, {
    [model.provider]: settingsInference([]),
    [otherProvider]: settingsInference([]),
  }, {
    config: { defaultModel: { provider: model.provider, model: model.model } },
    userGrants: { "owner-user": userSettingsGrants() },
    principalGrants: {
      ...principalGrants,
      "plugin:windline-agent": [...principalGrants["plugin:windline-agent"], `inference.providers.${otherProvider}.run`],
    },
  });
});

test("live settings affect delivery and interaction timeout immediately", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first" }]);
    await controlled.waitForCall(0);

    const changed = await settings.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "queueMode",
      mode: "live",
      op: "set",
      value: "interrupt",
    });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(findInput(changed.snapshot, "queueMode").value).toBe("interrupt");

    const interrupting = await send(scope, session.id, [{ type: "text", text: "interrupt" }]);
    expect((await first.done).outcome).toBe("cancelled");
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: "done" });
    await interrupting.done;

    const timeout = await settings.change(surface, {
      sessionId: changed.snapshot.sessionId,
      revision: changed.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "interactionTimeoutMs",
      mode: "live",
      op: "set",
      value: 10,
    });
    expect(timeout.ok).toBe(true);
    const interaction = await scope.requestInteraction(surface, {
      sessionId: session.id,
      kind: "approval",
      prompt: "Confirm?",
    });
    expect(interaction.status).toBe("timed_out");

    if (timeout.ok) {
      const threshold = await settings.change(surface, {
        sessionId: timeout.snapshot.sessionId,
        revision: timeout.snapshot.revision,
        delegation: ownerProof.delegation,
        inputId: "compactionThreshold",
        mode: "live",
        op: "set",
        value: 0.65,
      });
      expect(threshold.ok).toBe(true);
      if (threshold.ok) expect(findInput(threshold.snapshot, "compactionThreshold").value).toBe(0.65);
    }
    await settings.close(surface, { sessionId: opened.snapshot.sessionId, delegation: ownerProof.delegation });
  }, { [model.provider]: controlled.provider }, {
    userGrants: { "owner-user": userSettingsGrants() },
    principalGrants,
  });
});

test("default model selection stays disabled without Agent inference permissions", async () => {
  await withAgent(async ({ agent }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    if (!opened.ok) console.error("settings-only access result", opened);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(findInput(opened.snapshot, "defaultModel").disabled).toBe(true);
    const rejected = await settings.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "defaultModel",
      mode: "configured",
      op: "set",
      value: { provider: model.provider, model: alternateModel.id },
    });
    expect(rejected).toMatchObject({ ok: false, code: "DISABLED" });
    await settings.close(surface, { sessionId: opened.snapshot.sessionId, delegation: ownerProof.delegation });
  }, { [model.provider]: settingsInference([]) }, {
    config: { defaultModel: { provider: model.provider, model: model.model } },
    userGrants: { "owner-user": settingsOnlyGrants },
  });
});

test("discovery config is complete and live settings persist alongside existing Agent settings", async () => {
  const configured = {
    enabled: false,
    defaultLimit: 5,
    alwaysExpose: ["search", "test-tools/lookup"],
    alwaysDefer: ["test-tools/*"],
  };
  const configuredComplete = {
    enabled: false,
    defaultLimit: 5,
    maxLimit: 20,
    maxResultTokens: 4_096,
    alwaysExpose: configured.alwaysExpose,
    alwaysDefer: configured.alwaysDefer,
  };
  const changed = {
    enabled: true,
    defaultLimit: 9,
    maxLimit: 18,
    maxResultTokens: 6_000,
    alwaysExpose: ["provider/tool"],
    alwaysDefer: [],
  };

  await withAgent(async ({ agent, dataDir, reopenAgent }) => {
    expect(currentSettings(agent).current().discovery).toEqual(configuredComplete);
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(findInput(opened.snapshot, "discovery").default).toEqual(discoveryInputValue(configuredComplete));

    const invalid = await settings.change(surface, {
      sessionId: opened.snapshot.sessionId,
      revision: opened.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "discovery",
      mode: "live",
      op: "set",
      value: discoveryInputValue({ ...changed, alwaysExpose: ["test-tools/bad*pattern"] }),
    });
    expect(invalid).toMatchObject({ ok: false, code: "INVALID" });
    if (invalid.ok || !("snapshot" in invalid)) return;

    const savedDiscovery = await settings.change(surface, {
      sessionId: invalid.snapshot.sessionId,
      revision: invalid.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "discovery",
      mode: "live",
      op: "set",
      value: discoveryInputValue(changed),
    });
    expect(savedDiscovery.ok).toBe(true);
    if (!savedDiscovery.ok) return;
    expect(currentSettings(agent).current().discovery).toEqual(changed);

    const savedQueueMode = await settings.change(surface, {
      sessionId: savedDiscovery.snapshot.sessionId,
      revision: savedDiscovery.snapshot.revision,
      delegation: ownerProof.delegation,
      inputId: "queueMode",
      mode: "live",
      op: "set",
      value: "interrupt",
    });
    expect(savedQueueMode.ok).toBe(true);
    const persisted = JSON.parse(await readFile(join(dataDir, "settings.json"), "utf8")) as {
      version: number;
      values: Record<string, unknown>;
    };
    expect(persisted.version).toBe(1);
    expect(persisted.values).toMatchObject({ discovery: changed, queueMode: "interrupt" });

    await settings.close(surface, { sessionId: opened.snapshot.sessionId, delegation: ownerProof.delegation });
    const restarted = await reopenAgent();
    expect(currentSettings(restarted).current()).toMatchObject({ discovery: changed, queueMode: "interrupt" });
  }, {}, {
    config: { discovery: configured },
    userGrants: { "owner-user": userSettingsGrants() },
  });
});

test("directs threshold changes to the active Context provider", async () => {
  await withAgent(async ({ agent }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    if (!opened.ok) throw new Error(opened.code);
    const { sessionId, revision } = opened.snapshot;
    expect(findInput(opened.snapshot, "compactionThreshold")).toMatchObject({
      disabled: true, disabledReason: expect.stringContaining("test-context"),
    });
    expect(await settings.change(surface, {
      sessionId, revision, ...ownerProof, inputId: "compactionThreshold", mode: "live", op: "set", value: 0.3,
    })).toMatchObject({ ok: false, code: "DISABLED" });
  }, {}, {
    userGrants: { "owner-user": userSettingsGrants() },
    contextProvider: {
      async buildSystemPrompt() { return { rendered: "", estimatedTokens: 0, sections: [], loadedFiles: [] }; },
      async decorateMessage() { return []; },
      async listTransformRules() { return { version: 1, rules: [] }; },
      async estimateTokens() { return 0; },
    },
  });
});

test("stages a custom summarizer and hides picker entries without losing session model information", async () => {
  const requests: unknown[] = [];
  const custom = { ...initialModel, id: "custom-summary", label: "Summary model", contextWindow: 20000 };
  await withAgent(async ({ agent, scope, reopen }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    if (!opened.ok) throw new Error(opened.code);
    let { snapshot } = opened;
    const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, ...ownerProof });
    const stage = async (inputId: string, value: SettingValue) => {
      const result = await settings.change(surface, { ...proof(), inputId, value, mode: "configured", op: "set" });
      if (!result.ok) throw new Error(result.code);
      snapshot = result.snapshot;
    };
    await stage("customModels", [custom, custom]);
    expect(snapshot.issues[0]?.inputId).toBe("customModels");
    await stage("customModels", [custom]);
    await stage("summarizerModel", { provider: model.provider });
    await stage("summarizerModel", { provider: model.provider, model: custom.id });
    await stage("hiddenModels", [`${model.provider}/${alternateModel.id}`]);
    expect(snapshot.issues).toEqual([]);
    expect(await scope.listModels(surface, ownerProof)).not.toContainEqual(custom);
    expect((await settings.save(surface, proof())).ok).toBe(true);

    const restarted = await reopen();
    const catalog = await restarted.listModels(surface, ownerProof);
    expect(catalog).toContainEqual(custom);
    expect(catalog.find(m => m.id === alternateModel.id)?.metadata?.hidden).toBe(true);
    const { session } = await createSession(restarted);
    await (await send(restarted, session.id, [{ type: "text", text: "Background details. ".repeat(300) }])).done;
    await restarted.compactSession(surface, session.id, ownerProof);
    expect(requests.at(-1)).toMatchObject({ model: custom.id });
  }, { [model.provider]: settingsInference(requests) }, {
    userGrants: { "owner-user": userSettingsGrants() }, principalGrants,
  });
});

test("restricts Auto approvals and tool exposure without widening startup permissions", async () => {
  const controlled = controlledInference();
  let invoked = 0;
  let prompts = 0;
  const tools = Object.fromEntries(["allowed", "other", "excluded"].map(name => [
    name, toolProvider(name, async () => { invoked++; return { content: [] }; }),
  ]));
  await withAgent(async ({ agent, scope, reopenAgent }) => {
    const settings = agent.settingsScope();
    const opened = await settings.open(surface, ownerProof);
    if (!opened.ok) throw new Error(opened.code);
    let { snapshot } = opened;
    const proof = () => ({ sessionId: snapshot.sessionId, revision: snapshot.revision, ...ownerProof });
    const visibility = findInput(snapshot, "hiddenTools");
    expect(visibility.type === "multiselect" && visibility.options.map(option => option.value))
      .toEqual(["allowed/lookup", "other/lookup"]);
    const approvals = findInput(snapshot, "autoApproveTools");
    expect(approvals.type === "multiselect" && approvals.options.length).toBe(1);
    const { session } = await createSession(scope);
    await scope.updateSession(surface, session.id, { approvalMode: "auto" }, ownerProof);
    const turn = await send(scope, session.id, [{ type: "text", text: "Test tools" }]);
    const call = await controlled.waitForCall(0);
    const invoke = (id: string, name: string) => call.options.tools!.call(id, name, {}, call.options.signal!);
    await invoke("first", "allowed_lookup");
    expect(invoked).toBe(1);
    expect(prompts).toBe(0);
    for (const [inputId, value] of [["autoApproveTools", []], ["hiddenTools", ["other/lookup"]]] as const) {
      const result = await settings.change(surface, { ...proof(), inputId, mode: "configured", op: "set", value: [...value] });
      if (!result.ok) throw new Error(result.code);
      snapshot = result.snapshot;
    }
    expect((await settings.save(surface, proof())).ok).toBe(true);
    expect((await invoke("blocked", "other_lookup")).errorCode).toBe("TOOL_PERMISSION_DENIED");
    await invoke("second", "allowed_lookup");
    expect(prompts).toBe(1);
    expect(invoked).toBe(2);
    call.finish({ reason: "stop", text: "done" });
    await turn.done;
    const restarted = await reopenAgent();
    const saved = currentSettings(restarted);
    expect(saved.autoApproveTools()).toEqual([]);
    expect(saved.isToolExposed("other", "lookup")).toBe(false);
    expect(saved.isToolExposed("excluded", "lookup")).toBe(false);
  }, { [model.provider]: controlled.provider }, {
    tools, approveTools: true, userGrants: { "owner-user": userSettingsGrants() }, principalGrants,
    config: { exposedTools: ["allowed/lookup", "other/lookup"],
      autoApproveTools: [{ source: "windline", provider: "allowed", tool: "lookup" }] },
    afterEvent({ envelope }) { if (envelope.event === "AgentInteraction") prompts++; },
  });
});

test("an old discovery response cannot repopulate the model cache after a provider change", async () => {
  const started = Promise.withResolvers<void>();
  const previous = Promise.withResolvers<ModelInfo[]>();
  let calls = 0;
  const provider = {
    ...settingsInference([]),
    async listModels() {
      calls++;
      if (calls !== 1) return [alternateModel];
      started.resolve();
      return previous.promise;
    },
  };
  await withAgent(async ({ agent, scope }) => {
    const initial = scope.listModels(surface, ownerProof);
    await started.promise;
    agent.invalidateProviderModels(model.provider);
    const ids = async () => (await scope.listModels(surface, ownerProof)).map(m => m.id);
    expect(await ids()).toEqual([alternateModel.id]);
    previous.resolve([initialModel]);
    await initial;
    expect(await ids()).toEqual([alternateModel.id]);
    expect(calls).toBe(2);
  }, { [model.provider]: provider }, { userGrants: { "owner-user": userSettingsGrants() }, principalGrants });
});
