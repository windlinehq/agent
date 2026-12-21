import { AsyncLocalStorage } from "node:async_hooks";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentInteractionEvent, InferenceRunRequest, InferenceScopeProvider, ModelInfo } from "@windline/sdk";
import { discardTemporaryDirectory } from "./cleanup";
import { controlledInference, createSession, inference, model, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

test("applies model catalog overrides and uses defaultModel below the project and session", async () => {
  const requests: InferenceRunRequest[] = [];
  const base = { id: model.model, provider: model.provider, label: "Default", supportsTools: true } satisfies ModelInfo;
  const custom = { ...base, id: "custom-model", label: "Custom" };
  const hidden = { ...base, id: "hidden-model" };
  const provider = {
    ...inference(async (_call, request) => { requests.push(request); return { reason: "stop", text: "answer" }; }),
    async listModels() { return [base, hidden]; },
  };
  await withAgent(async ({ scope }) => {
    const catalog = await scope.listModels(surface, { provider: model.provider, ...ownerProof });
    expect(catalog).toHaveLength(2);
    expect(catalog).toContainEqual({ ...base, contextWindow: 5000, efforts: ["high"] });
    expect(catalog).toContainEqual(custom);
    const { session, project } = await createSession(scope, { selectedModel: null });
    const first = await send(scope, session.id, [{ type: "text", text: "configured fallback" }]);
    await first.done;
    await scope.updateProject(surface, project.id, { defaultModel: { ...model, model: "project-model" } }, ownerProof);
    const second = await send(scope, session.id, [{ type: "text", text: "project default" }]);
    await second.done;
    await scope.setSessionModel(surface, session.id, { ...model, model: "session-model" }, ownerProof);
    const third = await send(scope, session.id, [{ type: "text", text: "session override" }]);
    await third.done;
    expect(requests.map(({ model: name }) => name)).toEqual([model.model, "project-model", "session-model"]);
  }, { [model.provider]: provider }, {
    config: {
      defaultModel: { ...model },
      modelCatalog: {
        overrides: [
          { provider: model.provider, id: model.model, contextWindow: 5000, efforts: ["high"] },
          { provider: model.provider, id: hidden.id, show: false },
        ],
        custom: [custom],
      },
    },
  });
});

test("filters the turn tool catalog and bridge with exposedTools", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "look up an entry" }]);
    const call = await controlled.waitForCall(0);
    const specs = call.request.handoff?.tools;
    expect(specs?.map(({ name }) => name)).toEqual(["visible"]);
    expect(call.options.tools?.list()).toEqual(specs);
    call.finish({ reason: "stop", text: "answer" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    config: { exposedTools: ["catalog/visible"] },
    tools: {
      catalog: toolProvider("catalog", async () => ({ content: [] }), undefined, "visible"),
      hidden: toolProvider("hidden", async () => ({ content: [] })),
    },
  });
});

test("hides configured models in pickers while retaining their model information", async () => {
  const base = { id: model.model, provider: model.provider, label: "Available", supportsTools: true } satisfies ModelInfo;
  const provider = {
    ...inference(async () => ({ reason: "stop", text: "unused" })),
    async listModels() { return [base]; },
  };
  await withAgent(async ({ scope }) => {
    const listed = await scope.listModels(surface, ownerProof);
    expect(listed).toContainEqual(expect.objectContaining({
      provider: model.provider,
      id: model.model,
      metadata: { hidden: true },
    }));
  }, { [model.provider]: provider }, { config: { hiddenModels: [`${model.provider}/${model.model}`] } });
});

test("model discovery drops removed providers and includes providers added after startup", async () => {
  const firstModel = { provider: "first-provider", id: "first-model", label: "First", supportsTools: true } satisfies ModelInfo;
  const secondModel = { provider: "second-provider", id: "second-model", label: "Second", supportsTools: true } satisfies ModelInfo;
  const first = inference(async () => ({ reason: "stop", text: "unused" }));
  first.listModels = async () => [firstModel];
  const second = inference(async () => ({ reason: "stop", text: "unused" }));
  second.listModels = async () => [secondModel];
  const providers: Record<string, InferenceScopeProvider> = { "first-provider": first };

  await withAgent(async ({ scope }) => {
    expect(await scope.listModels(surface, { provider: "first-provider", ...ownerProof })).toEqual([firstModel]);
    delete providers["first-provider"];
    expect(await scope.listModels(surface, { provider: "first-provider", ...ownerProof })).toEqual([]);

    providers["second-provider"] = second;
    expect(await scope.listModels(surface, ownerProof)).toEqual([secondModel]);
  }, providers);
});

test("uses configured interrupt delivery and the default interaction deadline", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await controlled.waitForCall(0);
    const next = await send(scope, session.id, [{ type: "text", text: "interrupting input" }]);
    expect(await first.done).toMatchObject({ outcome: "cancelled" });
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: "answer" });
    await next.done;
    expect(await scope.requestInteraction(surface, {
      sessionId: session.id, kind: "approval", prompt: "Confirm?",
    })).toMatchObject({ status: "timed_out", approved: false });
  }, { [model.provider]: controlled.provider }, {
    config: { queueMode: "interrupt", interactionTimeoutMs: 10 },
    beforeEvent({ event, data }) {
      if (event === "AgentInteraction") expect(data).toMatchObject({ timeoutMs: 10 });
    },
  });
});

test("project creation and updates resolve symlinks across directories", async () => {
  const parent = await mkdtemp(join(tmpdir(), "windline-agent-roots-"));
  try {
    const allowed = join(parent, "allowed");
    const outside = join(parent, "outside");
    const alias = join(allowed, "link");
    await mkdir(allowed);
    await mkdir(outside);
    await symlink(outside, alias, "dir");
    await withAgent(async ({ scope }) => {
      const project = await scope.createProject(surface, { name: "Allowed project", workspaceDir: allowed, ...ownerProof });
      expect(project.workspaceDir).toBe(allowed);
      const second = await scope.createProject(surface, { name: "Second", workspaceDir: alias, ...ownerProof });
      expect(second.workspaceDir).toBe(outside);
      expect((await scope.updateProject(surface, project.id, { workspaceDir: alias }, ownerProof)).workspaceDir).toBe(outside);
    });
  } finally {
    discardTemporaryDirectory(parent);
  }
});

function nativeInference(run: Parameters<typeof inference>[0]): InferenceScopeProvider {
  const provider = inference(run);
  return {
    ...provider,
    async getCapabilities(call) {
      const base = await provider.getCapabilities(call);
      return {
        ...base, canDisableNativeTools: false, nativeToolsDisabled: false,
        unmediatedNativeTools: [{ name: "native-test-tool", canDisable: false, enabledByDefault: true }],
      };
    },
  };
}

for (const [optIn, granted] of [[false, true], [true, false], [true, true]]) {
  test(`requires both config opt-in and a native tool grant (opt-in ${optIn}, grant ${granted})`, async () => {
    const calls: InferenceRunRequest[] = [];
    const provider = nativeInference(async (_call, request) => {
      calls.push(request);
      return { reason: "stop", text: "answer" };
    });
    const grants = ["agent.projects.write", "agent.sessions.create", "inference.run"];
    if (granted) grants.push("inference.native_tools.use");
    await withAgent(async ({ scope }) => {
      const { session } = await createSession(scope);
      const turn = await send(scope, session.id, [{ type: "text", text: "input" }]);
      const finish = await turn.done;
      if (optIn && granted) {
        expect(finish.outcome).toBe("completed");
        expect(calls).toMatchObject([{ allowNativeTools: true }]);
      } else {
        expect(finish).toMatchObject({ outcome: "failed", errorCode: "permission_denied" });
        expect(calls).toEqual([]);
      }
    }, { [model.provider]: provider }, {
      config: { allowUnmediatedNativeTools: optIn }, userGrants: { "owner-user": grants },
    });
  });
}

test("native approvals are bound to the provider, operation and live inference attempt", async () => {
  const controlled = controlledInference();
  const provider = nativeInference(controlled.provider.run);
  const displayed = new Map<string, ReturnType<typeof Promise.withResolvers<AgentInteractionEvent>>>();
  const grants = ["agent.projects.write", "agent.sessions.create", "inference.run", "inference.native_tools.use"];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "input" }]);
    const call = await controlled.waitForCall(0);
    const approve = call.options.requestApproval!;
    const ask = async (id: string, signal?: AbortSignal) => {
      const shown = Promise.withResolvers<AgentInteractionEvent>();
      displayed.set(id, shown);
      const decision = approve({ toolCallId: id, prompt: "Read a file?" }, signal);
      const event = await shown.promise;
      expect(event).toMatchObject({
        caller: `plugin:${model.provider}`, kind: "approval", prompt: "Read a file?",
        sessionId: session.id, runId: turn.runId, operationRef: { kind: "tool_call", id },
      });
      const answer = (approved: boolean) => scope.respondToInteraction(surface, event.interactionId, {
        sessionId: session.id, runId: turn.runId, operationRef: event.operationRef, approved, ...ownerProof,
      });
      return { decision, answer };
    };
    const abort = new AbortController();
    const cancelled = await ask("first", abort.signal);
    const accepted = await ask("second");
    abort.abort();
    expect(await cancelled.decision).toBe(false);
    expect((await cancelled.answer(true)).accepted).toBe(false);
    expect((await accepted.answer(true)).accepted).toBe(true);
    expect(await accepted.decision).toBe(true);
    const question = Promise.withResolvers<AgentInteractionEvent>();
    displayed.set("question", question);
    const selected = call.options.requestUserInput!({
      toolCallId: "question", prompt: "Which color?", options: [{ label: "Red" }, { label: "Blue" }],
    });
    const event = await question.promise;
    expect(event.kind).toBe("question");
    expect(event.options?.[1]).toEqual({ id: "2", label: "Blue" });
    await scope.respondToInteraction(surface, event.interactionId, {
      sessionId: session.id, runId: turn.runId, operationRef: event.operationRef, selectedOptionId: "2", ...ownerProof,
    });
    expect(await selected).toBe("Blue");
    const revoked = await ask("third");
    grants.pop();
    await revoked.answer(true);
    expect(await revoked.decision).toBe(false);
    grants.push("inference.native_tools.use");
    const pending = await ask("last");
    call.finish({ reason: "stop", text: "done" });
    await turn.done;
    expect(await pending.decision).toBe(false);
    expect(await approve({ prompt: "After completion?" })).toBe(false);
    expect(await call.options.requestUserInput!({ toolCallId: "stale", prompt: "After completion?" })).toBeUndefined();
  }, { [model.provider]: provider }, {
    config: { allowUnmediatedNativeTools: true }, userGrants: { "owner-user": grants },
    afterEvent({ envelope }) {
      if (envelope.event !== "AgentInteraction") return;
      const event = envelope.data as AgentInteractionEvent;
      displayed.get(event.operationRef!.id)?.resolve(event);
    },
  });
});

test("a configured tool-free summarizer cannot run on a provider with unavoidable native tools", async () => {
  const summarizer = { provider: "test-summarizer", model: "test-summary" };
  let invoked = false;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "prior text ".repeat(600) }]);
    expect((await turn.done).outcome).toBe("completed");
    const compact = async () => scope.compactSession(surface, session.id, ownerProof);
    const [result] = await Promise.allSettled([compact()]);
    expect(invoked).toBe(false);
    expect(result.status).toBe("rejected");
  }, {
    [model.provider]: inference(async () => ({ reason: "stop", text: "answer" })),
    [summarizer.provider]: nativeInference(async () => { invoked = true; return { reason: "stop", text: "summary" }; }),
  }, { config: { summarizerModel: summarizer } });
});

test("detects a changed cwd when a missing directory becomes a symlink", async () => {
  const parent = await mkdtemp(join(tmpdir(), "windline-agent-dispatch-"));
  try {
    const allowed = join(parent, "allowed");
    const outside = join(parent, "outside");
    const workspaceDir = join(allowed, "project");
    await mkdir(allowed);
    await mkdir(outside);
    const requests: InferenceRunRequest[] = [];
    const provider = inference(async (_call, request) => {
      requests.push(request);
      return { reason: "stop", text: "answer" };
    });
    await withAgent(async ({ scope }) => {
      const project = await scope.createProject(surface, { name: "Test project", workspaceDir, ...ownerProof });
      const session = await scope.createSession(surface, { projectId: project.id, model, ...ownerProof });
      await symlink(outside, workspaceDir);
      const turn = await send(scope, session.id, [{ type: "text", text: "start turn" }]);
      const result = await turn.done;
      expect(requests).toHaveLength(0);
      expect(result.outcome).toBe("failed");
    }, { [model.provider]: provider });
  } finally {
    discardTemporaryDirectory(parent);
  }
});

test("each queued turn runs in the submitting caller's config execution", async () => {
  const controlled = controlledInference();
  const execution = new AsyncLocalStorage<string | undefined>();
  await withAgent(async ({ context, scope }) => {
    context.config.capture = () => {
      const captured = execution.getStore();
      return operation => execution.run(captured, operation);
    };
    context.config.get = () => ({
      defaultModel: { provider: model.provider, model: execution.getStore() ?? "global" },
    });
    const { session } = await createSession(scope, { selectedModel: null });
    const submit = () => send(scope, session.id, [{ type: "text", text: "hello" }], { delivery: "queue" });
    const first = await execution.run("model-a", submit);
    const active = await controlled.waitForCall(0);
    const second = await execution.run("model-b", submit);
    const third = await submit();
    expect(active.request.model).toBe("model-a");
    active.finish({ reason: "stop", text: "a" });
    const next = await controlled.waitForCall(1);
    expect(next.request.model).toBe("model-b");
    next.finish({ reason: "stop", text: "b" });
    const last = await controlled.waitForCall(2);
    expect(last.request.model).toBe("global");
    last.finish({ reason: "stop", text: "c" });
    await Promise.all([first.done, second.done, third.done]);
  }, { [model.provider]: controlled.provider });
});
