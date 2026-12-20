import { expect, test } from "bun:test";
import { createSession, inference, model, otherProof, ownerProof, send, surface, withAgent } from "./fixture";

test("listSessions paginates with row-value keyset cursors across tied timestamps and project filters", async () => {
  await withAgent(async ({ agent, scope, dataDir }) => {
    const projectA = await scope.createProject(surface, { name: "A", workspaceDir: dataDir, ...ownerProof });
    const projectB = await scope.createProject(surface, { name: "B", workspaceDir: dataDir, ...ownerProof });

    const ins = agent.store.db.prepare(`
      INSERT INTO sessions (id, project_id, title, status, approval_mode, owner_user_id, caller, created_at, updated_at)
      VALUES (?, ?, ?, 'active', 'manual', ?, ?, ?, ?)
    `);
    const rows: Array<[string, string, string, string]> = [
      ["s-01", projectA.id, "owner-user", "2026-01-01T00:00:01.000Z"],
      ["s-02", projectA.id, "owner-user", "2026-01-01T00:00:02.000Z"],
      ["s-03", projectB.id, "owner-user", "2026-01-01T00:00:02.000Z"],
      ["s-04", projectA.id, "other-user", "2026-01-01T00:00:02.000Z"],
      ["s-05", projectA.id, "owner-user", "2026-01-01T00:00:02.000Z"],
      ["s-06", projectB.id, "owner-user", "2026-01-01T00:00:03.000Z"],
      ["s-07", projectA.id, "owner-user", "2026-01-01T00:00:03.000Z"],
    ];
    for (const [id, projectId, owner, createdAt] of rows) {
      ins.run(id, projectId, id, owner, surface.caller, createdAt, createdAt);
    }

    const collect = async (filter: { projectId?: string; limit: number; delegation: string }) => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await scope.listSessions(surface, { ...filter, ...(cursor ? { cursor } : {}) });
        seen.push(...page.sessions.map((session) => session.id));
        cursor = page.nextCursor;
      } while (cursor);
      return seen;
    };

    expect(await collect({ limit: 2, ...ownerProof })).toEqual(["s-07", "s-06", "s-05", "s-03", "s-02", "s-01"]);
    expect(await collect({ projectId: projectA.id, limit: 2, ...ownerProof })).toEqual(["s-07", "s-05", "s-02", "s-01"]);
    expect(await collect({ limit: 2, ...otherProof })).toEqual(["s-04"]);

    const globalPlan = agent.store.db.query(`
      EXPLAIN QUERY PLAN
      SELECT * FROM sessions WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT 10
    `).all("2026-01-01T00:00:03.000Z", "s-07") as Array<{ detail: string }>;
    expect(globalPlan.some((row) => row.detail.includes("SEARCH sessions USING INDEX sessions_created"))).toBe(true);

    const projectPlan = agent.store.db.query(`
      EXPLAIN QUERY PLAN
      SELECT * FROM sessions WHERE project_id = ? AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT 10
    `).all(projectA.id, "2026-01-01T00:00:03.000Z", "s-07") as Array<{ detail: string }>;
    expect(projectPlan.some((row) => row.detail.includes("SEARCH sessions USING INDEX sessions_project_created"))).toBe(true);
  });
});

test("getSessionMessages uses the active message index to skip reverted tails and preserves includeReverted", async () => {
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    for (let seq = 1; seq <= 20; seq++) {
      agent.store.insertMessage({
        id: `m-${seq}`,
        sessionId: session.id,
        projectId: session.projectId,
        seq,
        role: seq % 2 === 1 ? "user" : "assistant",
        kind: "user",
        caller: surface.caller,
        ownerUserId: session.ownerUserId,
        parts: [{ type: "text", text: `message ${seq}` }],
      });
    }
    agent.store.setReverted(session.id, 6);

    const tail = await scope.getSessionMessages(surface, session.id, { beforeSeq: Number.MAX_SAFE_INTEGER, limit: 3, ...ownerProof });
    expect(tail.map((message) => message.seq)).toEqual([4, 5, 6]);

    const earlier = await scope.getSessionMessages(surface, session.id, { beforeSeq: tail[0]!.seq, limit: 3, ...ownerProof });
    expect(earlier.map((message) => message.seq)).toEqual([1, 2, 3]);

    const bounded = await scope.getSessionMessages(surface, session.id, { afterSeq: 1, beforeSeq: 6, limit: 10, ...ownerProof });
    expect(bounded.map((message) => message.seq)).toEqual([2, 3, 4, 5]);

    const withReverted = await scope.getSessionMessages(surface, session.id, {
      beforeSeq: Number.MAX_SAFE_INTEGER,
      limit: 3,
      includeReverted: true,
      ...ownerProof,
    });
    expect(withReverted.map((message) => message.seq)).toEqual([18, 19, 20]);

    const plan = agent.store.db.query(`
      EXPLAIN QUERY PLAN
      SELECT * FROM messages WHERE session_id = ? AND seq < ? AND reverted = 0 ORDER BY seq DESC LIMIT 3
    `).all(session.id, Number.MAX_SAFE_INTEGER) as Array<{ detail: string }>;
    expect(plan.some((row) => row.detail.includes("messages_session_active_seq"))).toBe(true);
  });
});

test("compacted handoff tail loading preserves ordering including interleaved pre-boundary runs and provider fallbacks", async () => {
  const seenA: Array<{ entries: Array<{ id: string; kind: string }> }> = [];
  const seenB: Array<{ entries: Array<{ id: string; kind: string }> }> = [];
  const providerA = inference(async (_call, request) => {
    seenA.push(request.handoff as { entries: Array<{ id: string; kind: string }> });
    return { reason: "stop", text: "reply A", usage: { inputTokens: 10, outputTokens: 5 } };
  });
  const providerB = inference(async (_call, request) => {
    seenB.push(request.handoff as { entries: Array<{ id: string; kind: string }> });
    return { reason: "stop", text: "reply B", usage: { inputTokens: 10, outputTokens: 5 } };
  });
  const modelB = { provider: "alternate-inference", model: "alternate-model" };

  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope, { selectedModel: model });
    const db = agent.store.db;

    // Verify index plans used by compacted tail loading.
    const markerPlan = db.query(`
      EXPLAIN QUERY PLAN
      SELECT id FROM messages WHERE session_id = ? AND reverted = 0 AND kind = 'compaction' ORDER BY seq
    `).all(session.id) as Array<{ detail: string }>;
    expect(markerPlan.some((row) => row.detail.includes("messages_session_compaction"))).toBe(true);

    const interleavedPlan = db.query(`
      EXPLAIN QUERY PLAN
      SELECT 1
      FROM runs AS r
      CROSS JOIN messages AS m INDEXED BY messages_run ON m.run_id = r.id
      WHERE r.session_id = ? AND r.rowid > ?
        AND m.session_id = ? AND m.reverted = 0 AND m.seq < ?
        AND r.status != 'queued'
      LIMIT 1
    `).all(session.id, 1, session.id, 10) as Array<{ detail: string }>;
    expect(interleavedPlan.some((row) => row.detail.includes("runs_session_rowid"))).toBe(true);
    expect(interleavedPlan.some((row) => row.detail.includes("messages_run"))).toBe(true);

    // Case 1: Interleaved pre-boundary run (run2 queued at seq 2 before run1 wrote its answer at seq 3).
    // Compaction covers through seq 3 (run1 answer), so run2's seq 2 message sorts AFTER the boundary and must remain visible.
    const ts = "2026-01-01T00:00:00.000Z";
    const insRun = db.prepare(`
      INSERT INTO runs (id, session_id, kind, inference_provider, model_json, owner_user_id, caller, untrusted, message_id, status, outcome, created_at, started_at, ended_at)
      VALUES (?, ?, 'turn', ?, ?, ?, ?, 0, ?, 'completed', 'completed', ?, ?, ?)
    `);
    insRun.run("run-1", session.id, model.provider, JSON.stringify(model), session.ownerUserId, surface.caller, "u-1", ts, ts, ts);
    insRun.run("run-2", session.id, model.provider, JSON.stringify(model), session.ownerUserId, surface.caller, "u-2", ts, ts, ts);

    agent.store.insertMessage({
      id: "u-1", sessionId: session.id, projectId: session.projectId, seq: 1, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-1",
      parts: [{ type: "text", text: "first prompt" }],
    });
    agent.store.insertMessage({
      id: "u-2", sessionId: session.id, projectId: session.projectId, seq: 2, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-2",
      parts: [{ type: "text", text: "queued before answer" }],
    });
    agent.store.insertMessage({
      id: "a-1", sessionId: session.id, projectId: session.projectId, seq: 3, role: "assistant", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-1",
      parts: [{ type: "text", text: "first answer" }],
    });
    agent.store.insertMessage({
      id: "a-2", sessionId: session.id, projectId: session.projectId, seq: 4, role: "assistant", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-2",
      parts: [{ type: "text", text: "second answer" }],
    });
    agent.store.insertMessage({
      id: "comp-readable", sessionId: session.id, projectId: session.projectId, seq: 5, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: session.ownerUserId,
      parts: [{
        type: "compaction", compactionId: "comp-readable", owner: "plugin", ownerPluginId: "windline-agent",
        coversThroughMessageId: "a-1", summary: "Summary through a-1",
      }],
    });

    const firstTurn = await send(scope, session.id, [{ type: "text", text: "follow-up 1" }]);
    expect((await firstTurn.done).outcome).toBe("completed");
    expect(seenA.at(-1)!.entries.map((entry) => entry.id)).toEqual([
      "comp-readable", "u-2", "a-2", firstTurn.messageId,
    ]);

    // Case 2: Non-interleaved compaction marker after firstTurn -> fast path skips all earlier history.
    const msgsAfterFirst = await scope.getSessionMessages(surface, session.id, { ...ownerProof });
    const firstReply = msgsAfterFirst.at(-1)!;
    agent.store.insertMessage({
      id: "comp-opaque-a", sessionId: session.id, projectId: session.projectId, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: session.ownerUserId,
      parts: [{
        type: "compaction", compactionId: "comp-opaque-a", owner: "harness", provider: model.provider,
        coversThroughMessageId: firstReply.id, summary: null,
      }],
    });

    // Same provider uses opaque marker (only marker + new input).
    const secondTurn = await send(scope, session.id, [{ type: "text", text: "follow-up 2" }]);
    expect((await secondTurn.done).outcome).toBe("completed");
    expect(seenA.at(-1)!.entries.map((entry) => entry.id)).toEqual([
      "comp-opaque-a", secondTurn.messageId,
    ]);

    // Switching to provider B falls back to earlier readable marker (comp-readable) and preserves u-2 (interleaved).
    await scope.setSessionModel(surface, session.id, modelB, ownerProof);
    const thirdTurn = await send(scope, session.id, [{ type: "text", text: "follow-up on B" }]);
    expect((await thirdTurn.done).outcome).toBe("completed");
    const idsOnB = seenB.at(-1)!.entries.map((entry) => entry.id);
    expect(idsOnB[0]).toBe("comp-readable");
    expect(idsOnB).toContain("u-2");
    expect(idsOnB).toContain(firstTurn.messageId);
    expect(idsOnB).toContain(secondTurn.messageId);
    expect(idsOnB.at(-1)).toBe(thirdTurn.messageId);
    expect(idsOnB).not.toContain("comp-opaque-a");
    expect(idsOnB).not.toContain("u-1");
    expect(idsOnB).not.toContain("a-1");
  }, { [model.provider]: providerA, [modelB.provider]: providerB });
});

type InternalTranscriptRow = {
  id: string;
  seq: number;
  kind: string;
  session_id: string;
  parts_json: string;
  run_id: string | null;
  run_status: string | null;
  run_order: number | null;
  origin_session_id: string | null;
};

type AgentTranscriptInternals = {
  tryLoadCompactedTailRows: (
    sessionId: string,
    targetProvider: string,
    isVisible: (row: { run_id: string | null; run_status: string | null }) => boolean,
    includeRunId: string | undefined,
    stopBeforeMessageId: string | undefined,
  ) => InternalTranscriptRow[] | null;
  loadAssembledTranscriptRows: (
    sessionId: string,
    targetProvider: string,
    options?: { includeRunId?: string; stopBeforeMessageId?: string },
  ) => InternalTranscriptRow[];
  orderTranscriptRows: <T extends { seq: number; run_order: number | null }>(rows: T[]) => T[];
  assembleHandoffRows: (orderedRows: InternalTranscriptRow[], targetProvider: string) => InternalTranscriptRow[];
};

function referenceFullLoadIds(
  agent: { store: { db: { query: (sql: string) => { all: (sessionId: string) => unknown[] } } } },
  internals: AgentTranscriptInternals,
  sessionId: string,
  targetProvider: string,
  options?: { includeRunId?: string; stopBeforeMessageId?: string },
): string[] {
  const includeRunId = options?.includeRunId;
  const stopBeforeMessageId = options?.stopBeforeMessageId;
  const isVisible = (row: { run_id: string | null; run_status: string | null }): boolean =>
    !row.run_id || (includeRunId !== undefined && row.run_id === includeRunId) || row.run_status !== "queued";
  const allRows = agent.store.db.query(`
    SELECT m.*, mm.headers_json, r.kind AS run_kind, r.outcome AS run_outcome,
      r.status AS run_status, r.rowid AS run_order,
      r.session_id AS origin_session_id,
      r.inference_provider AS origin_provider, r.model_json AS origin_model_json
    FROM messages AS m
    LEFT JOIN message_metadata AS mm ON mm.message_id = m.id
    LEFT JOIN runs AS r ON r.id = m.run_id
    WHERE m.session_id = ? AND m.reverted = 0
    ORDER BY m.seq
  `).all(sessionId) as InternalTranscriptRow[];
  let ordered = internals.orderTranscriptRows(allRows.filter(isVisible));
  if (stopBeforeMessageId !== undefined) {
    const stopIndex = ordered.findIndex((row) => row.id === stopBeforeMessageId);
    ordered = stopIndex >= 0 ? ordered.slice(0, stopIndex) : [];
  }
  return internals.assembleHandoffRows(ordered, targetProvider).map((row) => row.id);
}

test("compacted tail loading falls back on non-monotonic tail run_order instead of dropping compaction history (repro 1)", async () => {
  const seen: Array<{ entries: Array<{ id: string }> }> = [];
  const provider = inference(async (_call, request) => {
    seen.push(request.handoff as { entries: Array<{ id: string }> });
    return { reason: "stop", text: "ok", usage: { inputTokens: 10, outputTokens: 5 } };
  });

  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope, { selectedModel: model });
    const db = agent.store.db;
    const ts = "2026-01-01T00:00:00.000Z";
    const insRun = db.prepare(`
      INSERT INTO runs (id, session_id, kind, inference_provider, model_json, owner_user_id, caller, untrusted, message_id, status, outcome, created_at, started_at, ended_at)
      VALUES (?, ?, 'turn', ?, ?, ?, ?, 0, ?, 'completed', 'completed', ?, ?, ?)
    `);
    insRun.run("run-1", session.id, model.provider, JSON.stringify(model), session.ownerUserId, surface.caller, "m1", ts, ts, ts);
    insRun.run("run-2", session.id, model.provider, JSON.stringify(model), session.ownerUserId, surface.caller, "m3", ts, ts, ts);

    agent.store.insertMessage({
      id: "m1", sessionId: session.id, projectId: session.projectId, seq: 1, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-1",
      parts: [{ type: "text", text: "m1" }],
    });
    agent.store.insertMessage({
      id: "m2", sessionId: session.id, projectId: session.projectId, seq: 2, role: "assistant", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-1",
      parts: [{ type: "text", text: "m2" }],
    });
    agent.store.insertMessage({
      id: "m3", sessionId: session.id, projectId: session.projectId, seq: 3, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-2",
      parts: [{ type: "text", text: "m3" }],
    });
    agent.store.insertMessage({
      id: "m4", sessionId: session.id, projectId: session.projectId, seq: 4, role: "assistant", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-2",
      parts: [{ type: "text", text: "m4" }],
    });
    agent.store.insertMessage({
      id: "c1", sessionId: session.id, projectId: session.projectId, seq: 5, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: session.ownerUserId,
      parts: [{
        type: "compaction", compactionId: "c1", owner: "plugin", ownerPluginId: "windline-agent",
        coversThroughMessageId: "m1", summary: "S1",
      }],
    });
    agent.store.insertMessage({
      id: "c2", sessionId: session.id, projectId: session.projectId, seq: 6, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: session.ownerUserId, runId: "run-1",
      parts: [{
        type: "compaction", compactionId: "c2", owner: "plugin", ownerPluginId: "windline-agent",
        coversThroughMessageId: "m3", summary: "S2",
      }],
    });

    const internals = agent as unknown as AgentTranscriptInternals;
    const isVisible = (row: { run_id: string | null; run_status: string | null }) =>
      !row.run_id || row.run_status !== "queued";

    const expected = ["c1", "m2", "m3", "m4"];
    expect(referenceFullLoadIds(agent, internals, session.id, model.provider)).toEqual(expected);
    expect(internals.loadAssembledTranscriptRows(session.id, model.provider).map((row) => row.id)).toEqual(expected);
    expect(internals.tryLoadCompactedTailRows(session.id, model.provider, isVisible, undefined, undefined)).toBeNull();

    const turn = await send(scope, session.id, [{ type: "text", text: "next" }]);
    expect((await turn.done).outcome).toBe("completed");
    expect(seen.at(-1)!.entries.map((entry) => entry.id)).toEqual([...expected, turn.messageId]);
  }, { [model.provider]: provider });
});

test("compacted tail loading falls back on inverted manual compaction tail and pairs queued runs in run order (repro 2)", async () => {
  const seen: Array<{ entries: Array<{ id: string }> }> = [];
  const provider = inference(async (_call, request) => {
    seen.push(request.handoff as { entries: Array<{ id: string }> });
    return { reason: "stop", text: "ok", usage: { inputTokens: 10, outputTokens: 5 } };
  });

  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope, { selectedModel: model });
    const db = agent.store.db;
    const ts = "2026-01-01T00:00:00.000Z";
    const insRun = db.prepare(`
      INSERT INTO runs (id, session_id, kind, inference_provider, model_json, owner_user_id, caller, untrusted, message_id, status, outcome, created_at, started_at, ended_at)
      VALUES (?, ?, 'turn', ?, ?, ?, ?, 0, ?, 'completed', 'completed', ?, ?, ?)
    `);
    for (const [runId, msgId] of [["run-1", "u1"], ["run-2", "u2"], ["run-3", "u3"], ["run-4", "u4"], ["run-5", "u5"]] as const) {
      insRun.run(runId, session.id, model.provider, JSON.stringify(model), session.ownerUserId, surface.caller, msgId, ts, ts, ts);
    }

    const msgs: Array<[string, number, "user" | "assistant", string | undefined]> = [
      ["u1", 1, "user", "run-1"],
      ["a1", 2, "assistant", "run-1"],
      ["u2", 3, "user", "run-2"],
      ["u3", 4, "user", "run-3"],
      ["u4", 5, "user", "run-4"],
      ["a4", 6, "assistant", "run-4"],
    ];
    for (const [id, seq, role, runId] of msgs) {
      agent.store.insertMessage({
        id, sessionId: session.id, projectId: session.projectId, seq, role, kind: "user",
        caller: surface.caller, ownerUserId: session.ownerUserId, runId,
        parts: [{ type: "text", text: id }],
      });
    }
    agent.store.insertMessage({
      id: "c1", sessionId: session.id, projectId: session.projectId, seq: 7, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: session.ownerUserId,
      parts: [{
        type: "compaction", compactionId: "c1", owner: "plugin", ownerPluginId: "windline-agent",
        coversThroughMessageId: "u2", summary: "Summary through u2",
      }],
    });
    agent.store.insertMessage({
      id: "a3", sessionId: session.id, projectId: session.projectId, seq: 8, role: "assistant", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-3",
      parts: [{ type: "text", text: "a3" }],
    });
    agent.store.insertMessage({
      id: "u5", sessionId: session.id, projectId: session.projectId, seq: 9, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: session.ownerUserId, runId: "run-5",
      parts: [{ type: "text", text: "u5" }],
    });

    const internals = agent as unknown as AgentTranscriptInternals;
    const isVisible = (row: { run_id: string | null; run_status: string | null }) =>
      !row.run_id || row.run_status !== "queued";

    const expected = ["c1", "u3", "a3", "u4", "a4", "u5"];
    expect(referenceFullLoadIds(agent, internals, session.id, model.provider)).toEqual(expected);
    expect(internals.loadAssembledTranscriptRows(session.id, model.provider).map((row) => row.id)).toEqual(expected);
    expect(internals.tryLoadCompactedTailRows(session.id, model.provider, isVisible, undefined, undefined)).toBeNull();

    const turn = await send(scope, session.id, [{ type: "text", text: "follow-up" }]);
    expect((await turn.done).outcome).toBe("completed");
    expect(seen.at(-1)!.entries.map((entry) => entry.id)).toEqual([...expected, turn.messageId]);
  }, { [model.provider]: provider });
});

test("orderTranscriptRows keeps leading nulls first and anchors later nulls after preceding runs", async () => {
  await withAgent(async ({ agent }) => {
    const internals = agent as unknown as AgentTranscriptInternals;
    const ordered = internals.orderTranscriptRows([
      { id: "n0", seq: 1, run_order: null },
      { id: "n1", seq: 2, run_order: null },
      { id: "r2-a", seq: 3, run_order: 2 },
      { id: "r1-a", seq: 4, run_order: 1 },
      { id: "n2", seq: 5, run_order: null },
      { id: "r1-b", seq: 6, run_order: 1 },
      { id: "r2-b", seq: 7, run_order: 2 },
      { id: "r3-a", seq: 8, run_order: 3 },
    ]);
    expect(ordered.map((row) => row.id)).toEqual(["n0", "n1", "r1-a", "r1-b", "r2-a", "n2", "r2-b", "r3-a"]);
  });
});

test("compacted tail loading takes fast path on normal ordered histories and matches full load across forks, protected inputs, and queued runs", async () => {
  const provider = inference(async () => ({ reason: "stop", text: "ok", usage: { inputTokens: 10, outputTokens: 5 } }));
  const modelB = { provider: "alternate-inference", model: "alternate-model" };

  await withAgent(async ({ agent, scope }) => {
    const internals = agent as unknown as AgentTranscriptInternals;
    const db = agent.store.db;
    const ts = "2026-01-01T00:00:00.000Z";
    const insRun = db.prepare(`
      INSERT INTO runs (id, session_id, kind, inference_provider, model_json, owner_user_id, caller, untrusted, message_id, status, outcome, created_at, started_at, ended_at)
      VALUES (?, ?, 'turn', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
    `);

    // 1. Normal ordered history with manual compaction (null run_id) and queued run -> fast path hits.
    const { session: orderedSession } = await createSession(scope, { selectedModel: model });
    insRun.run("ord-r1", orderedSession.id, model.provider, JSON.stringify(model), orderedSession.ownerUserId, surface.caller, "ord-u1", "completed", "completed", ts, ts, ts);
    insRun.run("ord-r2", orderedSession.id, model.provider, JSON.stringify(model), orderedSession.ownerUserId, surface.caller, "ord-u2", "completed", "completed", ts, ts, ts);
    insRun.run("ord-r3", orderedSession.id, model.provider, JSON.stringify(model), orderedSession.ownerUserId, surface.caller, "ord-u3", "queued", null, ts, null, null);

    agent.store.insertMessage({
      id: "ord-u1", sessionId: orderedSession.id, projectId: orderedSession.projectId, seq: 1, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: orderedSession.ownerUserId, runId: "ord-r1", parts: [{ type: "text", text: "u1" }],
    });
    agent.store.insertMessage({
      id: "ord-a1", sessionId: orderedSession.id, projectId: orderedSession.projectId, seq: 2, role: "assistant", kind: "user",
      caller: surface.caller, ownerUserId: orderedSession.ownerUserId, runId: "ord-r1", parts: [{ type: "text", text: "a1" }],
    });
    agent.store.insertMessage({
      id: "ord-c1", sessionId: orderedSession.id, projectId: orderedSession.projectId, seq: 3, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: orderedSession.ownerUserId,
      parts: [{ type: "compaction", compactionId: "ord-c1", owner: "plugin", ownerPluginId: "windline-agent", coversThroughMessageId: "ord-a1", summary: "S1" }],
    });
    agent.store.insertMessage({
      id: "ord-u2", sessionId: orderedSession.id, projectId: orderedSession.projectId, seq: 4, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: orderedSession.ownerUserId, runId: "ord-r2", parts: [{ type: "text", text: "u2" }],
    });
    agent.store.insertMessage({
      id: "ord-a2", sessionId: orderedSession.id, projectId: orderedSession.projectId, seq: 5, role: "assistant", kind: "user",
      caller: surface.caller, ownerUserId: orderedSession.ownerUserId, runId: "ord-r2", parts: [{ type: "text", text: "a2" }],
    });
    agent.store.insertMessage({
      id: "ord-u3", sessionId: orderedSession.id, projectId: orderedSession.projectId, seq: 6, role: "user", kind: "user",
      caller: surface.caller, ownerUserId: orderedSession.ownerUserId, runId: "ord-r3", parts: [{ type: "text", text: "u3" }],
    });

    const check = (
      sessionId: string,
      targetProvider: string,
      options?: { includeRunId?: string; stopBeforeMessageId?: string },
    ): boolean => {
      const includeRunId = options?.includeRunId;
      const isVisible = (row: { run_id: string | null; run_status: string | null }) =>
        !row.run_id || (includeRunId !== undefined && row.run_id === includeRunId) || row.run_status !== "queued";
      const fast = internals.tryLoadCompactedTailRows(sessionId, targetProvider, isVisible, includeRunId, options?.stopBeforeMessageId);
      const actual = internals.loadAssembledTranscriptRows(sessionId, targetProvider, options).map((row) => row.id);
      const expected = referenceFullLoadIds(agent, internals, sessionId, targetProvider, options);
      expect(actual).toEqual(expected);
      return fast !== null;
    };

    expect(check(orderedSession.id, model.provider)).toBe(true);
    expect(check(orderedSession.id, model.provider, { includeRunId: "ord-r3" })).toBe(true);
    expect(check(orderedSession.id, model.provider, { stopBeforeMessageId: "ord-u2" })).toBe(true);
    expect(check(orderedSession.id, model.provider, { stopBeforeMessageId: "ord-a1" })).toBe(false);

    // 2. Forked session: foreign-origin run in tail falls back; after a fork-local compaction past the fork point, fast path hits.
    const { session: parent } = await createSession(scope, { selectedModel: model });
    const pTurn1 = await send(scope, parent.id, [{ type: "text", text: "parent 1" }]);
    expect((await pTurn1.done).outcome).toBe("completed");
    const pTurn2 = await send(scope, parent.id, [{ type: "text", text: "parent 2" }]);
    expect((await pTurn2.done).outcome).toBe("completed");

    const forked = await scope.forkSession(surface, parent.id, { ...ownerProof });
    const forkedMsgs = await scope.getSessionMessages(surface, forked.id, { ...ownerProof });
    agent.store.insertMessage({
      id: "fork-c-early", sessionId: forked.id, projectId: forked.projectId, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: forked.ownerUserId,
      parts: [{ type: "compaction", compactionId: "fork-c-early", owner: "plugin", ownerPluginId: "windline-agent", coversThroughMessageId: forkedMsgs[0]!.id, summary: "early" }],
    });
    // Tail starts at a message whose origin run belongs to `parent`, so fast path must fall back.
    expect(check(forked.id, model.provider)).toBe(false);

    // Deleting the parent cascades its runs (making copied messages' run_order null); loading must still match full load.
    const forkedDeletedParent = await scope.forkSession(surface, parent.id, { ...ownerProof });
    const forkedDelMsgs = await scope.getSessionMessages(surface, forkedDeletedParent.id, { ...ownerProof });
    agent.store.insertMessage({
      id: "fork-del-c1", sessionId: forkedDeletedParent.id, projectId: forkedDeletedParent.projectId, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: forkedDeletedParent.ownerUserId,
      parts: [{ type: "compaction", compactionId: "fork-del-c1", owner: "plugin", ownerPluginId: "windline-agent", coversThroughMessageId: forkedDelMsgs[0]!.id, summary: "after delete" }],
    });
    await scope.deleteSession(surface, parent.id, { ...ownerProof });
    expect(check(forkedDeletedParent.id, model.provider)).toBe(true);

    // Fork-local turn + compaction covering through fork-local message -> all tail runs belong to `forked`, fast path hits.
    const fTurn1 = await send(scope, forked.id, [{ type: "text", text: "fork local 1" }]);
    expect((await fTurn1.done).outcome).toBe("completed");
    const forkedAfterTurn = await scope.getSessionMessages(surface, forked.id, { ...ownerProof });
    const forkLocalReply = forkedAfterTurn.at(-1)!;
    agent.store.insertMessage({
      id: "fork-c-local", sessionId: forked.id, projectId: forked.projectId, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: forked.ownerUserId,
      parts: [{ type: "compaction", compactionId: "fork-c-local", owner: "plugin", ownerPluginId: "windline-agent", coversThroughMessageId: forkLocalReply.id, summary: "local" }],
    });
    const fTurn2 = await send(scope, forked.id, [{ type: "text", text: "fork local 2" }]);
    expect((await fTurn2.done).outcome).toBe("completed");
    expect(check(forked.id, model.provider)).toBe(true);
    expect(check(forked.id, model.provider, { stopBeforeMessageId: fTurn2.messageId })).toBe(true);

    // 3. Deterministic synthetic fuzz matrix: interleavings, manual & provider compactions,
    //    cross-provider unreadable harness markers, queued runs, and protected stopBeforeMessageId.
    let seed = 0x51a7f3c9;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const randInt = (max: number): number => Math.floor(nextRand() * max);

    let fastHits = 0;
    let totalChecks = 0;
    for (let trial = 0; trial < 40; trial++) {
      const { session: syn } = await createSession(scope, { selectedModel: model });
      const runCount = 4 + randInt(4);
      const runIds: string[] = [];
      const queuedRunIds: string[] = [];
      for (let r = 0; r < runCount; r++) {
        const runId = `syn-${trial}-r${r}`;
        runIds.push(runId);
        const queued = r >= runCount - 2 && nextRand() < 0.35;
        if (queued) queuedRunIds.push(runId);
        insRun.run(
          runId, syn.id, model.provider, JSON.stringify(model), syn.ownerUserId, surface.caller,
          `syn-${trial}-m0`, queued ? "queued" : "completed", queued ? null : "completed", ts, queued ? null : ts, queued ? null : ts,
        );
      }

      const msgIds: string[] = [];
      const nonCompactionIds: string[] = [];
      const msgCount = 8 + randInt(6);
      const orderedTrial = trial < 12;
      let monotonicRunIdx = 0;
      for (let seq = 1; seq <= msgCount; seq++) {
        const id = `syn-${trial}-m${seq}`;
        msgIds.push(id);
        const isCompaction = nonCompactionIds.length > 0 && seq >= 3 && nextRand() < 0.25;
        if (isCompaction) {
          const coversThrough = nonCompactionIds[randInt(nonCompactionIds.length)]!;
          const manual = nextRand() < 0.6;
          const runId = manual
            ? undefined
            : orderedTrial
              ? runIds[monotonicRunIdx]!
              : runIds[randInt(runIds.length)]!;
          const opaqueHarness = nextRand() < 0.3;
          agent.store.insertMessage({
            id, sessionId: syn.id, projectId: syn.projectId, seq, role: "assistant", kind: "compaction",
            caller: "plugin:windline-agent", ownerUserId: syn.ownerUserId, runId,
            parts: [opaqueHarness
              ? { type: "compaction", compactionId: id, owner: "harness", provider: model.provider, coversThroughMessageId: coversThrough, summary: null }
              : { type: "compaction", compactionId: id, owner: "plugin", ownerPluginId: "windline-agent", coversThroughMessageId: coversThrough, summary: `sum-${seq}` }],
          });
        } else {
          nonCompactionIds.push(id);
          if (orderedTrial && monotonicRunIdx < runIds.length - 1 && nextRand() < 0.45) {
            monotonicRunIdx++;
          }
          const runId = orderedTrial
            ? runIds[monotonicRunIdx]!
            : nextRand() < 0.1
              ? undefined
              : runIds[randInt(runIds.length)]!;
          agent.store.insertMessage({
            id, sessionId: syn.id, projectId: syn.projectId, seq, role: seq % 2 === 1 ? "user" : "assistant", kind: "user",
            caller: surface.caller, ownerUserId: syn.ownerUserId, runId,
            parts: [{ type: "text", text: id }],
          });
        }
      }

      const providersToCheck = [model.provider, modelB.provider];
      const includeOptions: Array<string | undefined> = [undefined, ...queuedRunIds.slice(0, 1)];
      const stopOptions: Array<string | undefined> = [
        undefined,
        msgIds[Math.floor(msgIds.length / 2)],
        msgIds.at(-1),
      ];
      for (const targetProvider of providersToCheck) {
        for (const includeRunId of includeOptions) {
          for (const stopBeforeMessageId of stopOptions) {
            totalChecks++;
            if (check(syn.id, targetProvider, { includeRunId, stopBeforeMessageId })) fastHits++;
          }
        }
      }
    }

    expect(totalChecks).toBeGreaterThan(200);
    expect(fastHits).toBeGreaterThan(0);
  }, { [model.provider]: provider, [modelB.provider]: provider });
});
