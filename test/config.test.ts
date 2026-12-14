import { expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceRunRequest, InferenceScopeProvider, ModelInfo } from "@windline/sdk";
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

test("confines project workspace creation and updates to canonical allowed roots", async () => {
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
      const create = async () => scope.createProject(surface, { name: "Denied project", workspaceDir: alias, ...ownerProof });
      const update = async () => scope.updateProject(surface, project.id, { workspaceDir: alias }, ownerProof);
      const outcomes = await Promise.allSettled([create(), update()]);
      expect(outcomes.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    }, {}, { config: { allowedWorkspaceRoots: [allowed] } });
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

test.each(["default", "configured"])("rechecks %s workspace confinement when a missing directory becomes a symlink", async (policy) => {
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
    }, { [model.provider]: provider }, { config: policy === "configured" ? { allowedWorkspaceRoots: [allowed] } : {} });
  } finally {
    discardTemporaryDirectory(parent);
  }
});
