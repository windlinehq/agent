import { expect, test } from "bun:test";
import { controlledInference, createSession, model, ownerProof, send, surface, withAgent } from "./fixture";

const provider = { caller: "plugin:subagent" };
const other = { caller: "plugin:other" };
const principalGrants = {
  [provider.caller]: ["agent.subagents.spawn"],
  [other.caller]: ["agent.subagents.spawn"],
  [surface.caller]: ["agent.sessions.*"],
};

test("inspection and stop are scoped to the provider, parent session and active parent run", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope }) => {
    const { session, project } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Delegate" }]);
    const parent = await controlled.waitForCall(0);
    const query = { parentRunId: turn.runId, parentSessionId: session.id };
    const input = { ...query, projectId: project.id, model };
    const a = await scope.createSession(provider, input);
    const b = await scope.createSession(provider, input);
    const foreign = await scope.createSession(other, input);
    const manual = await scope.createSession(surface, { projectId: project.id, parentSessionId: session.id, ...ownerProof });
    const first = agent.listSubagents(provider, { ...query, limit: 1 });
    expect(first.nextCursor).toBeString();
    const second = agent.listSubagents(provider, { ...query, cursor: first.nextCursor, limit: 1 });
    expect(second.nextCursor).toBeUndefined();
    const children = [...first.subagents, ...second.subagents];
    expect(children.map(child => child.sessionId).sort()).toEqual([a.id, b.id].sort());
    expect(children.map(child => child.status)).toEqual(["idle", "idle"]);
    for (const sessionId of [foreign.id, manual.id, session.id]) {
      await expect(agent.readSubagent(provider, { ...query, sessionId })).rejects.toThrow("not a subagent");
      await expect(agent.stopSubagent(provider, { ...query, sessionId })).rejects.toThrow("not a subagent");
    }
    expect(() => agent.listSubagents(provider, { ...query, parentSessionId: a.id })).toThrow("active run");
    expect(() => agent.listSubagents({ caller: "plugin:no-grant" }, query)).toThrow();
    parent.finish({ reason: "stop", text: "Done" });
    await turn.done;
    await expect(agent.readSubagent(provider, { ...query, sessionId: a.id })).rejects.toThrow("active run");
    await expect(agent.stopSubagent(provider, { ...query, sessionId: a.id })).rejects.toThrow("active run");
  }, { [model.provider]: controlled.provider }, { principalGrants });
});

test("stop cancels only the selected subagent and its own workers and allows follow-ups", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope }) => {
    const { session, project } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Delegate" }]);
    const parent = await controlled.waitForCall(0);
    const child = await scope.createSession(provider, { projectId: project.id, parentRunId: turn.runId, model });
    const query = { parentSessionId: session.id, parentRunId: turn.runId, sessionId: child.id };
    const work = await send(scope, child.id, [{ type: "text", text: "Original task" }]);
    await controlled.waitForCall(1);
    const input = { projectId: project.id, parentRunId: work.runId, model };
    const nested = await scope.createSession(provider, input);
    const foreign = await scope.createSession(other, input);
    const nestedWork = await send(scope, nested.id, [{ type: "text", text: "Nested task" }]);
    await controlled.waitForCall(2);
    const foreignWork = await send(scope, foreign.id, [{ type: "text", text: "Independent" }]);
    const independent = await controlled.waitForCall(3);

    expect(await agent.stopSubagent(provider, query)).toEqual({
      sessionId: child.id, cancelledRunId: work.runId, droppedRunIds: [], cancelledSubagentIds: [nested.id],
    });
    expect((await work.done).outcome).toBe("cancelled");
    expect((await nestedWork.done).outcome).toBe("cancelled");
    expect(parent.options.signal?.aborted).toBe(false);
    expect(independent.options.signal?.aborted).toBe(false);
    expect(await agent.stopSubagent(provider, query)).toEqual({
      sessionId: child.id, droppedRunIds: [], cancelledSubagentIds: [],
    });
    const transcript = await agent.readSubagent(provider, query);
    expect(transcript.status).toBe("cancelled");
    expect(transcript.messages[0].parts).toEqual([{ type: "text", text: "Original task" }]);
    const next = await scope.sendMessage(provider, {
      sessionId: child.id, parentRunId: turn.runId, parts: [{ type: "text", text: "Resume" }],
    });
    const resumed = await controlled.waitForCall(4);
    expect(resumed.request.runId).toBe(next.runId);
    resumed.finish({ reason: "stop", text: "Resumed" });
    independent.finish({ reason: "stop", text: "Independent" });
    await foreignWork.done;
    parent.finish({ reason: "stop", text: "Done" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, { principalGrants });
});

test("reads the saved transcript in both directions without reverted messages, reasoning or image bytes", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope }) => {
    const { session, project } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Delegate" }]);
    const parent = await controlled.waitForCall(0);
    const child = await scope.createSession(provider, { projectId: project.id, parentRunId: turn.runId, model });
    const query = { parentRunId: turn.runId, parentSessionId: session.id, sessionId: child.id, limit: 2 };
    const common = { sessionId: child.id, ownerUserId: child.ownerUserId, caller: provider.caller, kind: "internal" as const };
    agent.store.insertMessage({ ...common, role: "user", parts: [{ type: "text", text: "Go" }] });
    agent.store.insertMessage({ ...common, role: "assistant", parts: [
      { type: "reasoning", text: "Private" }, { type: "tool_call", name: "lookup", callId: "a", input: { q: "x" } },
    ] });
    agent.store.insertMessage({ ...common, role: "tool", parts: [{
      type: "tool_result", name: "lookup", callId: "a", content: [
        { type: "image", mimeType: "image/png", data: "image bytes" }, { type: "text", text: "Found" },
      ],
    }] });
    agent.store.insertMessage({ ...common, role: "assistant", parts: [{ type: "text", text: "Answer" }] });
    agent.store.insertMessage({ ...common, role: "user", parts: [{ type: "text", text: "Reverted" }] });
    agent.store.setReverted(child.id, 4);
    const last = await agent.readSubagent(provider, query);
    expect(last.messages.map(m => m.seq)).toEqual([3, 4]);
    expect(last.messages[0].parts).toMatchObject([{ type: "tool_result", content: [
      { type: "image", mimeType: "image/png" }, { type: "text", text: "Found" },
    ] }]);
    expect(JSON.stringify(last)).not.toContain("image bytes");
    const older = await agent.readSubagent(provider, { ...query, beforeSeq: last.nextBeforeSeq });
    expect(older.messages.map(m => m.seq)).toEqual([1, 2]);
    expect(older.messages[1].parts).toEqual([{ type: "tool_call", name: "lookup", callId: "a", input: { q: "x" } }]);
    const first = await agent.readSubagent(provider, { ...query, afterSeq: 0 });
    expect(first.messages).toEqual(older.messages);
    expect((await agent.readSubagent(provider, { ...query, afterSeq: first.nextAfterSeq })).messages).toEqual(last.messages);
    parent.finish({ reason: "stop", text: "Done" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, { principalGrants });
});

test("status shows pending interaction and terminal failure without exposing the interaction prompt", async () => {
  const controlled = controlledInference();
  const displayed = Promise.withResolvers<void>();
  await withAgent(async ({ agent, scope }) => {
    const { session, project } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Delegate" }]);
    const parent = await controlled.waitForCall(0);
    const query = { parentRunId: turn.runId, parentSessionId: session.id };
    const child = await scope.createSession(provider, { ...query, projectId: project.id, model });
    const work = await send(scope, child.id, [{ type: "text", text: "Begin" }]);
    const worker = await controlled.waitForCall(1);
    const pending = scope.requestInteraction(surface, {
      sessionId: child.id, runId: work.runId, kind: "question", prompt: "Private question",
    });
    await displayed.promise;
    const list = agent.listSubagents(provider, query);
    expect(list.subagents[0]).toMatchObject({ status: "waiting", activeRunId: work.runId });
    expect(JSON.stringify(list)).not.toContain("Private question");
    const state = await scope.getSessionState(surface, child.id, ownerProof);
    await scope.respondToInteraction(surface, state.interactions![0].interactionId, {
      sessionId: child.id, runId: work.runId, text: "Continue", ...ownerProof,
    });
    await pending;
    worker.finish({ reason: "error", text: "", error: { code: "provider_error", message: "Failed", retryable: false } });
    await work.done;
    expect(agent.listSubagents(provider, query).subagents[0]).toMatchObject({
      status: "failed", lastRun: { runId: work.runId, errorCode: "provider_error" },
    });
    parent.finish({ reason: "stop", text: "Done" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    principalGrants, afterEvent({ envelope }) { if (envelope.event === "AgentInteraction") displayed.resolve(); },
  });
});
