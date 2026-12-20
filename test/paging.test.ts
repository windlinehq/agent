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
