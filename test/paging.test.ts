import { expect, test } from "bun:test";
import { createSession, otherProof, ownerProof, surface, withAgent } from "./fixture";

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
  await withAgent(async ({ agent, scope, dataDir }) => {
    const { session } = await createSession(scope, { workspaceDir: dataDir });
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
