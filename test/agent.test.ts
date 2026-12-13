import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentScopeProvider, ModelRef } from "@windline/sdk";
import { controlledInference, model, otherProof, ownerProof, send, surface, withAgent } from "./fixture";

async function createSession(scope: AgentScopeProvider, options?: {
  proof?: { delegation: string };
  selectedModel?: ModelRef | null;
}) {
  const proof = options?.proof ?? ownerProof;
  const project = await scope.createProject(surface, {
    name: "Test project",
    workspaceDir: process.cwd(),
    delegation: proof.delegation,
  });
  const session = await scope.createSession(surface, {
    projectId: project.id,
    delegation: proof.delegation,
    ...(options?.selectedModel === null ? {} : { model: options?.selectedModel ?? model }),
  });
  return { project, session };
}

test("persists projects, owner-scoped sessions, messages, and content-addressed attachments", async () => {
  await withAgent(async ({ agent, scope, dataDir }) => {
    const { project, session } = await createSession(scope);
    const second = await scope.createSession(surface, {
      projectId: project.id,
      delegation: otherProof.delegation,
      model,
    });
    expect((agent.store.db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
    expect((agent.store.db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);

    const sent = await send(scope, session.id, [
      { type: "text", text: "searchable transcript text" },
      { type: "file", data: "aGVsbG8=", mimeType: "text/plain", name: "note.txt" },
    ]);
    expect((await sent.done).outcome).toBe("failed");

    const messages = await scope.getSessionMessages(surface, session.id, { delegation: ownerProof.delegation });
    expect(messages).toHaveLength(1);
    expect(messages[0].parts[0]).toEqual({ type: "text", text: "searchable transcript text" });
    const attachment = messages[0].parts[1];
    expect(attachment).toMatchObject({ type: "file", mimeType: "text/plain", name: "note.txt", sizeBytes: 5 });
    if (attachment.type !== "file") throw new Error("Expected a file part.");
    expect(await readFile(join(dataDir, "blobs", attachment.blobId), "utf8")).toBe("hello");

    const ownerSessions = await scope.listSessions(surface, { delegation: ownerProof.delegation });
    const otherSessions = await scope.listSessions(surface, { delegation: otherProof.delegation });
    expect(ownerSessions.sessions.map(({ id }) => id)).toEqual([session.id]);
    expect(otherSessions.sessions.map(({ id }) => id)).toEqual([second.id]);
    expect(await scope.searchMessages(surface, { text: "searchable", delegation: ownerProof.delegation })).toMatchObject([
      { sessionId: session.id, messageId: sent.messageId },
    ]);

    const updatedProject = await scope.updateProject(surface, project.id, { name: "Renamed project" }, ownerProof);
    expect(updatedProject.name).toBe("Renamed project");
    const updatedSession = await scope.updateSession(surface, session.id, { status: "archived" }, ownerProof);
    expect(updatedSession.status).toBe("archived");
    expect((await scope.getSessionOwner(surface, session.id)).ownerUserId).toBe("owner-user");
  });
});

test("forks and rewinds the canonical message transcript", async () => {
  await withAgent(async ({ scope }) => {
    const { project, session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first entry" }]);
    await first.done;
    const second = await send(scope, session.id, [{ type: "text", text: "second entry" }]);
    await second.done;
    const third = await send(scope, session.id, [{ type: "text", text: "third entry" }]);
    await third.done;

    const fork = await scope.forkSession(surface, session.id, {
      upToMessageId: second.messageId,
      projectId: project.id,
      delegation: ownerProof.delegation,
    });
    expect(fork.forkedFrom).toEqual({ sessionId: session.id, upToMessageId: second.messageId });
    const forkMessages = await scope.getSessionMessages(surface, fork.id, { delegation: ownerProof.delegation });
    expect(forkMessages.map((message) => message.parts[0])).toEqual([
      { type: "text", text: "first entry" },
      { type: "text", text: "second entry" },
    ]);

    const rewind = await scope.rewindSession(surface, session.id, second.messageId, ownerProof);
    expect(rewind.revertedMessageIds).toEqual([third.messageId]);
    const activeMessages = await scope.getSessionMessages(surface, session.id, { delegation: ownerProof.delegation });
    expect(activeMessages.map((message) => message.id)).toEqual([first.messageId, second.messageId]);
    const allMessages = await scope.getSessionMessages(surface, session.id, {
      delegation: ownerProof.delegation,
      includeReverted: true,
    });
    expect(allMessages.map((message) => message.id)).toEqual([first.messageId, second.messageId, third.messageId]);
  });
});

test("runs one inference turn at a time and queues the next input", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    const firstCall = await controlled.waitForCall(0);
    expect(firstCall.request.handoff).toMatchObject({
      version: 1,
      sessionId: session.id,
      input: { fromEntryId: first.messageId },
      target: model,
    });
    expect(firstCall.request.handoff?.entries).toHaveLength(1);

    const second = await send(scope, session.id, [{ type: "text", text: "second input" }]);
    expect(second.queued).toBe(true);
    const state = await scope.getSessionState(surface, session.id, ownerProof);
    expect(state.activeRunId).toBe(first.runId);
    expect(state.queuedInputs.map(({ runId }) => runId)).toEqual([second.runId]);

    firstCall.options.onEvent?.({ type: "text_delta", text: "first output" });
    firstCall.finish({ reason: "stop", text: "first output", usage: { inputTokens: 2, outputTokens: 2 } });
    expect((await first.done).outcome).toBe("completed");

    const secondCall = await controlled.waitForCall(1);
    expect(secondCall.request.runId).toBe(second.runId);
    secondCall.finish({ reason: "stop", text: "second output" });
    expect((await second.done).outcome).toBe("completed");

    const messages = await scope.getSessionMessages(surface, session.id, { delegation: ownerProof.delegation });
    expect(messages.map((message) => message.role)).toEqual(["user", "user", "assistant", "assistant"]);
    expect(messages[2].parts).toEqual([{ type: "text", text: "first output" }]);
    expect((await scope.getRun(surface, first.runId, ownerProof))?.status).toBe("completed");
    expect((await scope.getRun(surface, second.runId, ownerProof))?.status).toBe("completed");
  }, { [model.provider]: controlled.provider });
});

test("cancels queued runs without disturbing the active run and preserves partial output on interrupt", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const active = await send(scope, session.id, [{ type: "text", text: "active input" }]);
    const activeCall = await controlled.waitForCall(0);
    activeCall.options.onEvent?.({ type: "text_delta", text: "partial answer" });
    const queued = await send(scope, session.id, [{ type: "text", text: "queued input" }]);

    expect(await scope.cancelRun(surface, session.id, queued.runId, ownerProof)).toEqual({ cancelled: true, wasQueued: true });
    expect((await queued.done).outcome).toBe("cancelled");
    expect(await scope.cancelRun(surface, session.id, active.runId, ownerProof)).toEqual({ cancelled: true, wasQueued: false });
    expect((await active.done).outcome).toBe("cancelled");

    const run = await scope.getRun(surface, active.runId, ownerProof);
    expect(run?.outcome).toBe("cancelled");
    const messages = await scope.getSessionMessages(surface, session.id, { delegation: ownerProof.delegation });
    expect(messages.at(-1)).toMatchObject({ role: "assistant", aborted: true, parts: [{ type: "text", text: "partial answer" }] });
  }, { [model.provider]: controlled.provider });
});

test("interrupts an active session and cascades to active child sessions and queued inputs", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { project, session: parent } = await createSession(scope);
    const child = await scope.createSession(surface, {
      projectId: project.id,
      parentSessionId: parent.id,
      delegation: ownerProof.delegation,
      model,
    });
    const parentRun = await send(scope, parent.id, [{ type: "text", text: "parent input" }]);
    await controlled.waitForCall(0);
    const childRun = await send(scope, child.id, [{ type: "text", text: "child input" }]);
    await controlled.waitForCall(1);
    const childQueued = await send(scope, child.id, [{ type: "text", text: "queued child input" }]);

    const interrupted = await scope.interruptSession(surface, parent.id, { delegation: ownerProof.delegation });
    expect(interrupted.cancelledRunId).toBe(parentRun.runId);
    expect(interrupted.droppedRunIds).toEqual([]);
    expect(interrupted.cancelledSubagentIds).toEqual([child.id]);
    expect((await parentRun.done).outcome).toBe("cancelled");
    expect((await childRun.done).outcome).toBe("cancelled");
    expect((await childQueued.done).outcome).toBe("cancelled");
  }, { [model.provider]: controlled.provider });
});

test("stopping the plugin cancels queued runs before closing its database", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope, reopen }) => {
    const { session } = await createSession(scope);
    const active = await send(scope, session.id, [{ type: "text", text: "active input" }]);
    await controlled.waitForCall(0);
    const queued = await send(scope, session.id, [{ type: "text", text: "queued input" }]);

    await agent.close();
    expect((await active.done).outcome).toBe("cancelled");
    expect((await queued.done).outcome).toBe("cancelled");

    const restarted = await reopen();
    expect((await restarted.getRun(surface, active.runId, ownerProof))?.outcome).toBe("cancelled");
    expect((await restarted.getRun(surface, queued.runId, ownerProof))?.outcome).toBe("cancelled");
    expect((await restarted.getSessionState(surface, session.id, ownerProof)).queuedInputs).toEqual([]);
  }, { [model.provider]: controlled.provider });
});

test("interrupt delivery runs before earlier queued inputs and startup cancels stale queue rows", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope, reopen }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first" }]);
    const firstCall = await controlled.waitForCall(0);
    const queued = await send(scope, session.id, [{ type: "text", text: "queued" }]);
    const interrupt = await send(scope, session.id, [{ type: "text", text: "interrupt" }], { delivery: "interrupt" });
    firstCall.finish({ reason: "cancelled", text: "" });
    expect((await first.done).outcome).toBe("cancelled");

    const interruptCall = await controlled.waitForCall(1);
    expect(interruptCall.request.handoff?.input.fromEntryId).toBe(interrupt.messageId);
    interruptCall.finish({ reason: "stop", text: "interrupt answer" });
    await interrupt.done;
    const queuedCall = await controlled.waitForCall(2);
    expect(queuedCall.request.handoff?.input.fromEntryId).toBe(queued.messageId);
    queuedCall.finish({ reason: "stop", text: "queued answer" });
    await queued.done;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const staleRunId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    agent.store.db.query(`
      INSERT INTO runs (id, session_id, kind, owner_user_id, caller, status, created_at)
      VALUES (?, ?, 'turn', 'owner-user', ?, 'queued', ?)
    `).run(staleRunId, session.id, surface.caller, createdAt);
    agent.store.db.query(`
      INSERT INTO queue (id, run_id, session_id, kind, payload_json, delivery, caller, created_at)
      VALUES (?, ?, ?, 'turn', ?, 'queue', ?, ?)
    `).run(staleRunId, staleRunId, session.id, JSON.stringify({ inputId: "stale-input" }), surface.caller, createdAt);

    const restartedScope = await reopen();
    expect((await restartedScope.getRun(surface, staleRunId, ownerProof))?.outcome).toBe("cancelled");
    expect((await restartedScope.getSessionState(surface, session.id, ownerProof)).queuedInputs).toEqual([]);
  }, { [model.provider]: controlled.provider });
});
