import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as store from "../src/store";
import { AgentStore } from "../src/store";
import { controlledInference, createSession, model, otherProof, ownerProof, send, surface, background, withAgent } from "./fixture";

test("migrates legacy compactions to owner/provider metadata and nullable summaries", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "windline-compaction-migration-"));
  try {
    const db = new Database(join(dataDir, "agent.sqlite"), { create: true });
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_dir TEXT NOT NULL,
        default_model_json TEXT, metadata_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT, status TEXT NOT NULL, parent_session_id TEXT, forked_from_json TEXT, model_json TEXT,
        owner_user_id TEXT NOT NULL, caller TEXT NOT NULL, metadata_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects VALUES ('p', 'P', '/tmp', NULL, NULL, 'now', 'now');
      INSERT INTO sessions VALUES ('s', 'p', NULL, 'active', NULL, NULL, NULL, 'u', 'plugin:test', NULL, 'now', 'now');
      CREATE TABLE compactions (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT, covers_through_seq INTEGER NOT NULL, covers_through_message_id TEXT NOT NULL,
        trigger TEXT NOT NULL, summary TEXT NOT NULL, tokens_before INTEGER, tokens_after INTEGER, created_at TEXT NOT NULL
      );
      INSERT INTO compactions VALUES ('c', 's', 'r', 2, 'm', 'manual', 'legacy summary', NULL, NULL, 'now');
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, untrusted INTEGER NOT NULL DEFAULT 0,
        caller TEXT NOT NULL, owner_user_id TEXT NOT NULL, trigger_owner_user_id TEXT, run_id TEXT,
        parts_json TEXT NOT NULL, aborted INTEGER NOT NULL DEFAULT 0, reverted INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, UNIQUE(session_id, seq)
      );
      INSERT INTO messages (id, session_id, seq, role, kind, caller, owner_user_id, parts_json, created_at)
        VALUES ('m', 's', 1, 'assistant', 'compaction', 'plugin:test', 'u',
          '[{"type":"compaction","compactionId":"m","coversThroughMessageId":"prior","summary":"legacy summary"}]', 'now');
    `);
    db.close();

    const migrated = await AgentStore.open(dataDir);
    expect(migrated.getProject("p")).not.toHaveProperty("icon");
    expect(migrated.getSession("s")?.approvalMode).toBe("manual");
    expect(migrated.db.query("PRAGMA table_info(sessions)").all()).toContainEqual(
      expect.objectContaining({ name: "parent_run_id" }),
    );
    expect(migrated.db.query("SELECT owner, provider, owner_plugin_id, summary FROM compactions WHERE id = 'c'").get())
      .toEqual({ owner: "plugin", provider: null, owner_plugin_id: null, summary: "legacy summary" });
    expect(migrated.db.query("PRAGMA table_info(compactions)").all()).toContainEqual(
      expect.objectContaining({ name: "summary", notnull: 0 }),
    );
    migrated.db.query("UPDATE compactions SET summary = NULL WHERE id = 'c'").run();
    expect(migrated.db.query("SELECT summary FROM compactions WHERE id = 'c'").get()).toEqual({ summary: null });
    migrated.close();
    const reopened = await AgentStore.open(dataDir);
    expect(JSON.parse((reopened.db.query("SELECT parts_json FROM messages WHERE id = 'm'").get() as { parts_json: string }).parts_json))
      .toMatchObject([{ type: "compaction", owner: "plugin" }]);
    reopened.close();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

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
    expect(scope.getMessageFile).toBeFunction();
    expect(await readFile(join(dataDir, "blobs", attachment.blobId), "utf8")).toBe("hello");
    expect(await scope.getMessageFile?.(surface, session.id, messages[0].id, attachment.blobId, ownerProof)).toEqual({
      data: "aGVsbG8=", mimeType: "text/plain", name: "note.txt",
    });
    expect(await scope.getMessageFile?.(surface, second.id, messages[0].id, attachment.blobId, otherProof)).toBeNull();
    expect(await scope.getMessageFile?.(surface, session.id, messages[0].id, "0".repeat(64), ownerProof)).toBeNull();
    await expect(Promise.resolve().then(() => scope.getMessageFile?.(
      surface, session.id, messages[0].id, attachment.blobId, otherProof,
    ))).rejects.toThrow("agent.sessions");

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
    expect((await scope.getSessionOwner(background, session.id)).ownerUserId).toBe("owner-user");
  });
});

test("forks and rewinds the canonical message transcript", async () => {
  await withAgent(async ({ scope }) => {
    const { project, session } = await createSession(scope);
    const first = await send(scope, session.id, [
      { type: "text", text: "first entry" },
      { type: "file", data: "aGVsbG8=", mimeType: "text/plain", name: "fork-note.txt" },
    ]);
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
    const forkAttachment = forkMessages[0].parts.find((part) => part.type === "file");
    if (forkAttachment?.type !== "file") throw new Error("Expected the forked attachment.");
    expect(await scope.getMessageFile?.(surface, fork.id, forkMessages[0].id, forkAttachment.blobId, ownerProof)).toEqual({
      data: "aGVsbG8=", mimeType: "text/plain", name: "fork-note.txt",
    });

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

test("updates parent links, checks write access, and rejects cycles", async () => {
  await withAgent(async ({ scope }) => {
    const { project, session: root } = await createSession(scope);
    const child = await scope.createSession(surface, { projectId: project.id, delegation: ownerProof.delegation });
    const leaf = await scope.createSession(surface, { projectId: project.id, parentSessionId: child.id, delegation: ownerProof.delegation });
    const change = async (id: string, parentSessionId: string | null) =>
      scope.updateSession(surface, id, { parentSessionId }, ownerProof);
    expect((await change(child.id, root.id)).parentSessionId).toBe(root.id);
    await expect(change(root.id, leaf.id)).rejects.toThrow("ancestor");
    await expect(change(child.id, child.id)).rejects.toThrow("ancestor");
    await expect(change(child.id, "missing")).rejects.toThrow("not found");
    const other = await createSession(scope);
    await expect(change(child.id, other.session.id)).rejects.toThrow("same project");
    const privateSession = await createSession(scope, { proof: otherProof });
    await expect(change(child.id, privateSession.session.id)).rejects.toThrow("write");
    expect((await scope.getSession(surface, child.id, ownerProof))?.parentSessionId).toBe(root.id);
    expect((await change(leaf.id, root.id)).parentSessionId).toBe(root.id);
    expect((await change(child.id, null)).parentSessionId).toBeUndefined();
    expect((await scope.getSession(surface, child.id, ownerProof))?.parentSessionId).toBeUndefined();
  });
});

test("moves idle sessions between projects without changing their parent links", async () => {
  await withAgent(async ({ scope }) => {
    const { project: sourceProject, session: parent } = await createSession(scope);
    const destination = await scope.createProject(surface, {
      name: "Destination", workspaceDir: process.cwd(), delegation: ownerProof.delegation,
    });
    const child = await scope.createSession(surface, {
      projectId: sourceProject.id,
      parentSessionId: parent.id,
      delegation: ownerProof.delegation,
    });
    const moved = await scope.updateSession(surface, child.id, { projectId: destination.id }, ownerProof);
    expect(moved).toMatchObject({ projectId: destination.id, parentSessionId: parent.id });
    expect(moved.parentRunId).toBeUndefined();
    await expect(Promise.resolve().then(() => scope.updateSession(surface, child.id, { projectId: "missing-project" }, ownerProof)))
      .rejects.toThrow("was not found");
  });
});

test("session moves require destination project permission and reject busy sessions", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const destination = await scope.createProject(surface, {
      name: "Destination", workspaceDir: process.cwd(), delegation: ownerProof.delegation,
    });
    const parent = await scope.createSession(surface, { projectId: session.projectId, delegation: ownerProof.delegation });
    const active = await send(scope, session.id, [{ type: "text", text: "busy" }]);
    const call = await controlled.waitForCall(0);
    await expect(Promise.resolve().then(() => scope.updateSession(surface, session.id, { projectId: destination.id }, ownerProof)))
      .rejects.toThrow("busy session");
    await expect(Promise.resolve().then(() => scope.updateSession(surface, session.id, { parentSessionId: parent.id }, ownerProof)))
      .rejects.toThrow("before changing the parent");
    call.finish({ reason: "stop", text: "done" });
    await active.done;
    await expect(Promise.resolve().then(() => scope.updateSession(surface, session.id, { projectId: destination.id }, otherProof)))
      .rejects.toThrow("agent.projects.write");
    expect((await scope.getSession(surface, session.id, ownerProof))?.projectId).not.toBe(destination.id);
  }, { [model.provider]: controlled.provider }, {
    userGrants: { "other-user": ["agent.sessions.*"] },
  });
});

test("persists only verified originating parent run IDs and reports the latest turn", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope, reopen }) => {
    const { project, session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "parent turn" }]);
    const call = await controlled.waitForCall(0);
    const child = await scope.createSession(surface, { projectId: project.id, parentRunId: turn.runId });
    expect(child).toMatchObject({ parentSessionId: session.id, parentRunId: turn.runId });
    call.finish({ reason: "stop", text: "done" });
    await turn.done;
    const state = await scope.getSessionState(surface, session.id, ownerProof);
    expect(state.lastRun).toMatchObject({ runId: turn.runId, kind: "turn", status: "completed" });
    expect(state.lastRun).not.toHaveProperty("toolResult");
    await expect(scope.createSession(surface, { projectId: project.id, parentRunId: "unverified-run" }))
      .rejects.toThrow("running parent turn");
    const restarted = await reopen();
    expect(await restarted.getSession(surface, child.id, ownerProof)).toMatchObject({
      parentSessionId: session.id, parentRunId: turn.runId,
    });
  }, { [model.provider]: controlled.provider }, {
    principalGrants: { [surface.caller]: ["agent.sessions.*", "agent.subagents.spawn"] },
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

test("concurrent message retries share one queued turn and keep its receipt across restarts", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope, reopen, dataDir }) => {
    const { session } = await createSession(scope);
    const active = await send(scope, session.id, [{ type: "text", text: "first" }]);
    const first = await controlled.waitForCall(0);
    const input = {
      sessionId: session.id, ...ownerProof, idempotencyKey: "chat-123",
      parts: [{ type: "file" as const, data: "YQ==", mimeType: "text/plain" }],
    };
    const finished = Promise.withResolvers<void>();
    const callbacks: number[] = [];
    const results = await Promise.all([0, 1].map(index => scope.sendMessage(surface, input, {
      onDelta(delta) {
        if (delta.type === "finish") {
          callbacks.push(index);
          finished.resolve();
        }
      },
    })));
    const [original, retry] = results[0].deduplicated ? [results[1], results[0]] : results;
    expect(original.queued).toBe(true);
    expect(retry).toEqual({ ...original, deduplicated: true });
    expect((await scope.getSessionState(surface, session.id, ownerProof)).queuedInputs).toHaveLength(1);
    expect(await scope.sendMessage(surface, {
      ...input, delivery: "interrupt", parts: [{ ...input.parts[0], data: "Yg==" }],
    })).toEqual(retry);
    expect(await readdir(join(dataDir, "blobs"))).toHaveLength(1);
    expect(first.options.signal?.aborted).toBe(false);
    first.finish({ reason: "stop", text: "first answer" });
    await active.done;
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: "second answer" });
    await finished.promise;
    expect(callbacks).toEqual([results.indexOf(original)]);

    const restarted = await reopen();
    expect(await restarted.sendMessage(surface, input)).toEqual(retry);
    expect((await restarted.getSessionMessages(surface, session.id, ownerProof))
      .filter(message => message.role === "user")).toHaveLength(2);
    expect(controlled.calls).toHaveLength(2);
  }, { [model.provider]: controlled.provider });
});

test("message keys are scoped to the caller and session and never bypass write access", async () => {
  await withAgent(async ({ scope }) => {
    const { session, project } = await createSession(scope);
    const second = await scope.createSession(surface, { projectId: project.id, ...ownerProof });
    const input = {
      sessionId: session.id, ...ownerProof, idempotencyKey: "event-1",
      parts: [{ type: "text" as const, text: "hello" }],
    };
    await expect(scope.sendMessage(surface, { ...input, idempotencyKey: " " })).rejects.toThrow("non-empty");
    const original = await scope.sendMessage(surface, input);
    await expect(scope.sendMessage(surface, { ...input, ...otherProof })).rejects.toThrow("agent.sessions");
    expect(await scope.sendMessage(surface, input)).toEqual({ ...original, deduplicated: true });
    expect((await scope.sendMessage({ caller: "plugin:other" }, input)).runId).not.toBe(original.runId);
    expect((await scope.sendMessage(surface, { ...input, sessionId: second.id })).runId).not.toBe(original.runId);
    expect((await scope.sendMessage(surface, { ...input, idempotencyKey: "event-2" })).runId).not.toBe(original.runId);
  });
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

test("reloading Agent cancels and waits for a background sendMessage run", async () => {
  const controlled = controlledInference();
  const finished = Promise.withResolvers<{ outcome: string }>();
  await withAgent(async ({ agent, scope, reopen }) => {
    const { session } = await createSession(scope);
    const receipt = await scope.sendMessage(background, {
      sessionId: session.id,
      parts: [{ type: "text", text: "background work" }],
      backgroundContext: {
        backgroundId: "reload-test", grantId: "reload-test-grant", backgroundOwnerUserId: session.ownerUserId,
        allowedPermissions: ["inference.run"],
      },
    }, {
      onDelta(delta) {
        if (delta.type === "finish") finished.resolve(delta);
      },
    });

    const invocation = await controlled.waitForCall(0);
    const closing = agent.close();
    expect(invocation.options.signal?.aborted).toBe(true);
    await closing;
    expect(await finished.promise).toMatchObject({ outcome: "cancelled" });

    const restarted = await reopen();
    expect(await restarted.getRun(background, receipt.runId)).toMatchObject({ outcome: "cancelled" });
  }, { [model.provider]: controlled.provider }, {
    userGrants: {
      "owner-user": ["agent.projects.read", "agent.projects.write", "agent.sessions.create", "agent.sessions.*", "inference.run"],
    },
    principalGrants: { [background.caller]: ["agent.background.execute"] },
  });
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
    expect(interruptCall.request.handoff?.input?.fromEntryId).toBe(interrupt.messageId);
    interruptCall.finish({ reason: "stop", text: "interrupt answer" });
    await interrupt.done;
    const queuedCall = await controlled.waitForCall(2);
    expect(queuedCall.request.handoff?.input?.fromEntryId).toBe(queued.messageId);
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

test("returns null from getSession after deleting a session", async () => {
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    await scope.deleteSession(surface, session.id, ownerProof);
    expect(await scope.getSession(surface, session.id, ownerProof)).toBeNull();
  });
});

test("keeps queued inputs in arrival order when their timestamps tie", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const active = await send(scope, session.id, [{ type: "text", text: "active" }]);
    const activeCall = await controlled.waitForCall(0);
    const clock = spyOn(store, "nowIso").mockReturnValue("2026-12-13T00:00:00.000Z");
    const id = spyOn(store, "newId");
    try {
      id.mockReturnValueOnce("run-z").mockReturnValueOnce("input-z").mockReturnValueOnce("message-z");
      const first = await send(scope, session.id, [{ type: "text", text: "first queued input" }]);
      id.mockReturnValueOnce("run-a").mockReturnValueOnce("input-a").mockReturnValueOnce("message-a");
      const second = await send(scope, session.id, [{ type: "text", text: "second queued input" }]);
      const state = await scope.getSessionState(surface, session.id, ownerProof);
      expect(state.queuedInputs.map(({ runId }) => runId)).toEqual([first.runId, second.runId]);

      activeCall.finish({ reason: "stop", text: "answer" });
      await active.done;
      const next = await controlled.waitForCall(1);
      expect(next.request.runId).toBe(first.runId);
      next.finish({ reason: "stop", text: "first answer" });
      await first.done;
      const last = await controlled.waitForCall(2);
      expect(last.request.runId).toBe(second.runId);
      last.finish({ reason: "stop", text: "second answer" });
      await second.done;
    } finally {
      id.mockRestore();
      clock.mockRestore();
    }
  }, { [model.provider]: controlled.provider });
});

test("applies the message search limit to sessions visible to the caller", async () => {
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const { session: otherSession } = await createSession(scope, { proof: otherProof });
    const ownMessage = await send(scope, session.id, [{ type: "text", text: "A long description with many words and one keyword." }]);
    await ownMessage.done;
    await scope.sendMessage(surface, {
      sessionId: otherSession.id,
      parts: [{ type: "text", text: "keyword" }],
      ...otherProof,
    });

    expect(await scope.searchMessages(surface, { text: "keyword", limit: 1, ...ownerProof })).toMatchObject([
      { sessionId: session.id, messageId: ownMessage.messageId },
    ]);
  });
});

test("streams reasoning and structured output privately and records usage across a restart", async () => {
  const controlled = controlledInference();
  const usage = { inputTokens: 11, outputTokens: 7 };
  const outputSchema = { type: "object", properties: { answer: { type: "string" } } };
  await withAgent(async ({ scope, reopen }) => {
    const { session, project } = await createSession(scope, { selectedModel: null });
    await scope.updateProject(surface, project.id, { defaultModel: model }, ownerProof);
    const turn = await send(scope, session.id, [
      { type: "text", text: "Read the attachment" },
      { type: "file", data: "aGVsbG8=", mimeType: "text/plain" },
    ], { outputSchema, untrusted: true });
    const call = await controlled.waitForCall(0);
    expect(call.request.outputSchema).toEqual(outputSchema);
    const entry = call.request.handoff?.entries.find(({ id }) => id === turn.messageId);
    expect(entry?.untrusted).toBe(true);
    const attachment = entry?.parts.find((part) => part.type === "attachment_ref");
    if (!attachment) throw new Error("Expected an attachment reference.");
    if (!call.options.signal) throw new Error("Expected an inference abort signal.");
    expect(await call.options.attachments?.read(attachment.attachmentId, call.options.signal)).toMatchObject({
      data: "aGVsbG8=", mimeType: "text/plain",
    });

    call.options.onEvent?.({ type: "reasoning_delta", text: "Reasoning" });
    call.options.onEvent?.({ type: "text_delta", text: "Answer" });
    call.options.onEvent?.({ type: "usage", usage });
    call.finish({ reason: "stop", text: "Answer", structuredOutput: { answer: "hello" }, usage });
    expect(await turn.done).toMatchObject({ outcome: "completed", structuredOutput: { answer: "hello" }, usage });
    expect(turn.deltas.map(({ type }) => type)).toEqual(["reasoning_delta", "text_delta", "usage", "finish"]);

    const restarted = await reopen();
    expect(await restarted.getSessionUsage(surface, session.id, ownerProof)).toMatchObject({
      totals: usage, runs: [{ runId: turn.runId, model, usage }],
    });
  }, { [model.provider]: controlled.provider });
});
