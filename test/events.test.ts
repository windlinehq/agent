import { expect, test } from "bun:test";
import type { EventEnd, ToolInvocationRequest, ToolResult } from "@windline/sdk";
import { controlledInference, createSession, inference, model, ownerProof, send, surface, toolProvider, background, withAgent } from "./fixture";

test("TurnStart cancellation skips inference and emits a single redacted RunEnded", async () => {
  const controlled = controlledInference();
  const ended = Promise.withResolvers<EventEnd>();
  const events: EventEnd[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "private turn body" }], { untrusted: true });
    expect(await turn.done).toMatchObject({ outcome: "cancelled" });
    expect((await ended.promise).envelope.data).toMatchObject({
      runId: turn.runId, sessionId: session.id, untrusted: true, outcome: "cancelled",
    });
    expect(events.map(({ envelope }) => envelope.event)).toEqual(["TurnStart", "RunEnded"]);
    expect(events[0].cancelled).toBe(true);
    expect(JSON.stringify(events)).not.toContain("private turn body");
    expect(JSON.stringify(events)).not.toContain(ownerProof.delegation);
    expect(controlled.calls).toHaveLength(0);
  }, { [model.provider]: controlled.provider }, {
    beforeEvent({ event }, options) {
      if (event !== "TurnStart") return;
      expect(options?.editableFields).toEqual(["/metadata"]);
      return false;
    },
    afterEvent(end) {
      if (end.envelope.event === "TurnStart" || end.envelope.event === "RunEnded") events.push(end);
      if (end.envelope.event === "RunEnded") ended.resolve(end);
    },
  });
});

test("failed provider lifecycle preserves partial output with an aborted marker", async () => {
  const controlled = controlledInference();
  const ended = Promise.withResolvers<EventEnd>();
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "input" }]);
    const run = await controlled.waitForCall(0);
    run.options.onEvent?.({ type: "text_delta", text: "partial answer" });
    agent.handleProviderLifecycle("core:PluginMIA", {
      plugin: model.provider, scopes: ["inference@1"], severity: "minor", reason: "test timeout",
    });
    expect(run.options.signal?.aborted).toBe(true);
    expect(await turn.done).toMatchObject({ outcome: "failed" });
    expect((await ended.promise).envelope.data).toMatchObject({ runId: turn.runId, outcome: "failed" });
    expect((await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)).toMatchObject({
      role: "assistant", aborted: true, parts: [{ type: "text", text: "partial answer" }],
    });
  }, { [model.provider]: controlled.provider }, {
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") ended.resolve(end);
    },
  });
});

test("records unknown outcome after an in-flight tool with default idempotency goes MIA", async () => {
  const invoked = Promise.withResolvers<ToolInvocationRequest>();
  const ended = Promise.withResolvers<EventEnd>();
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const tool = await scope.runToolInSession(surface, { sessionId: session.id, toolName: "lookup", input: {}, ...ownerProof });
    const request = await invoked.promise;
    agent.handleProviderLifecycle("core:PluginMIA", {
      plugin: "catalog", scopes: ["tools@1"], severity: "minor", reason: "test timeout",
    });
    await ended.promise;
    expect(request.signal?.aborted).toBe(true);
    expect((await scope.getRun(surface, tool.runId, ownerProof))?.toolResult).toMatchObject({
      isError: true, errorCode: "TOOL_OUTCOME_UNKNOWN",
    });
  }, {}, {
    approveTools: true,
    tools: {
      catalog: toolProvider("catalog", async (_call, request) => {
        const stopped = Promise.withResolvers<ToolResult>();
        request.signal?.addEventListener("abort", () => stopped.resolve({ content: [], isError: true, cancelled: true }), { once: true });
        invoked.resolve(request);
        return stopped.promise;
      }, async () => true),
    },
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") ended.resolve(end);
    },
  });
});

test("ToolRun exposes both background job and session owners without private tool input", async () => {
  const events: EventEnd[] = [];
  const ended = Promise.withResolvers<EventEnd>();
  const ownerGrants = ["agent.projects.write", "agent.sessions.create"];
  const otherGrants: string[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const write = `agent.sessions.${session.id}.write`;
    ownerGrants.push(write);
    otherGrants.push(write);
    const tool = await scope.runToolInSession(background, {
      sessionId: session.id, toolName: "lookup", input: { text: "private tool input" }, untrusted: true,
      backgroundContext: { backgroundId: "test-job", grantId: "test-grant", backgroundOwnerUserId: "other-user", allowedPermissions: [] },
    });
    await ended.promise;
    expect(events.find(({ envelope }) => envelope.event === "ToolRun")?.envelope.data).toMatchObject({
      runId: tool.runId, ownerUserId: session.ownerUserId, backgroundOwnerUserId: "other-user", untrusted: true,
    });
    expect(JSON.stringify(events.filter(({ envelope }) => !envelope.event.endsWith("AgentInteraction")))).not.toContain("private tool input");
  }, {}, {
    userGrants: { "owner-user": ownerGrants, "other-user": otherGrants },
    approveTools: true,
    tools: { catalog: toolProvider("catalog", async () => ({ content: [] })) },
    afterEvent(end) {
      events.push(end);
      if (end.envelope.event === "RunEnded") ended.resolve(end);
    },
  });
});

test("cancelRun prevents dispatch while a TurnStart check is pending", async () => {
  const ended: EventEnd[] = [];
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const provider = inference(async () => {
    calls++;
    return { reason: "stop", text: "answer" };
  });
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "cancel before dispatch" }]);
    await checking.promise;
    const cancellation = scope.cancelRun(surface, session.id, turn.runId, ownerProof);
    release.resolve();
    const [result, finish] = await Promise.all([cancellation, turn.done]);
    expect({ cancelled: result.cancelled, outcome: finish.outcome, calls })
      .toEqual({ cancelled: true, outcome: "cancelled", calls: 0 });
  }, { [model.provider]: provider }, {
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") ended.push(end);
    },
    async beforeEvent({ event }) {
      if (event === "TurnStart") {
        checking.resolve();
        await release.promise;
      }
    },
  });
  expect(ended.map(end => end.envelope.data)).toMatchObject([{ outcome: "cancelled" }]);
});

for (const operation of ["cancelRun", "interruptSession"] as const) {
  test(`${operation} reaches a turn immediately after sendMessage returns`, async () => {
    const provider = inference(async () => ({ reason: "stop", text: "answer" }));
    await withAgent(async ({ scope }) => {
      const { session } = await createSession(scope);
      const turn = await send(scope, session.id, [{ type: "text", text: "cancel immediately" }]);
      if (operation === "cancelRun") {
        await scope.cancelRun(surface, session.id, turn.runId, ownerProof);
      } else {
        await scope.interruptSession(surface, session.id, ownerProof);
      }
      expect(await turn.done).toMatchObject({ outcome: "cancelled" });
    }, { [model.provider]: provider });
  });
}

test("logs failed turns and model discovery without exposing provider messages or prompts", async () => {
  const logs: string[] = [];
  const provider = inference(async () => ({
    reason: "error", text: "", error: { code: "rate_limit", retryable: true, message: "private response" },
  }));
  provider.listModels = async () => { throw new Error("private credentials"); };
  await withAgent(async ({ scope }) => {
    expect(await scope.listModels(surface, ownerProof)).toEqual([]);
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "private input" }]);
    expect(await turn.done).toMatchObject({ outcome: "failed" });
    expect(logs).toContain(`turn failed run=${turn.runId} code=rate_limit`);
    expect(logs.join("\n")).toContain("Model discovery failed for test-inference");
    expect(logs.join("\n")).not.toContain("private");
  }, { [model.provider]: provider }, {
    log(line) { logs.push(line); throw new Error("broken sink"); },
  });
});
