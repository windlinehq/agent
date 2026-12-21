import { expect, test } from "bun:test";
import { controlledInference, createSession, model, otherProof, ownerProof, rootProof, send, surface, withAgent } from "./fixture";

const rootGrants = { root: ["agent.sessions.*"] };

test("a transferred channel session keeps history, attribution and files after the sender is rebound", async () => {
  const service = "plugin:channel";
  const sender = { caller: service + ":sender" };
  const users: Record<string, string> = { [service]: "service", [sender.caller]: "owner-user" };
  await withAgent(async ({ scope, reopenAgent }) => {
    const { project } = await createSession(scope);
    const session = await scope.createSession(sender, { projectId: project.id, principalUserId: "owner-user" });
    const turn = await send(scope, session.id, [
      { type: "text", text: "historic" }, { type: "file", mimeType: "text/plain", data: "YQ==" },
    ]);
    await turn.done;
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    const file = messages[0]!.parts.find(part => part.type === "file")!;
    const agent = await reopenAgent();
    const api = agent.scope();
    await api.updateSession(surface, session.id, { approvalMode: "bypass" }, ownerProof);
    agent.store.db.query("INSERT INTO background_tools(intent_id, provider, job_id, tool_name) VALUES (?, 'test', 'test', 'test')")
      .run(turn.messageId);
    const moved = await api.transferSession(surface, session.id, "other-user", rootProof);
    expect(moved).toEqual({ ...session, updatedAt: moved.updatedAt, ownerUserId: "other-user", approvalMode: "manual" });
    expect(agent.store.db.query("SELECT 1 FROM background_tools").get()).toBeNull();
    expect(await api.transferSession(surface, session.id, "other-user", rootProof)).toEqual(moved);
    const after = (await reopenAgent()).scope();
    expect((await after.listSessions(surface, otherProof)).sessions).toEqual([moved]);
    expect((await after.listSessions(surface, ownerProof)).sessions.map(s => s.id)).not.toContain(session.id);
    await expect((async () => after.getSessionMessages(surface, session.id, ownerProof))()).rejects.toThrow();
    await expect(after.sendMessage(surface, { sessionId: session.id, parts: [{ type: "text", text: "blocked" }], ...ownerProof })).rejects.toThrow();
    expect(await after.getSessionMessages(surface, session.id, otherProof)).toEqual(messages);
    expect(await after.getRun(surface, turn.runId, otherProof)).toMatchObject({ ownerUserId: "owner-user" });
    expect(await after.getMessageFile!(surface, session.id, turn.messageId, file.blobId, otherProof))
      .toMatchObject({ data: "YQ==" });
    users[sender.caller] = "other-user";
    const principal = { principalUserId: "other-user" };
    expect(await after.getSession(sender, session.id, principal)).toEqual(moved);
    const next = await after.sendMessage(sender, { sessionId: session.id, ...principal, parts: [{ type: "text", text: "new" }] });
    expect(await after.getRun(sender, next.runId, principal)).toMatchObject({ ownerUserId: "other-user" });
  }, {}, { userGrants: rootGrants, principalUsers: users, principalGrants: { [service]: ["agent.sessions.create"], [sender.caller]: ["agent.sessions.create"] } });
});

test("transfer requires root, a scoped permission and an existing non-root account", async () => {
  const grants: string[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const transfer = (user = "other-user", proof = rootProof) => scope.transferSession(surface, session.id, user, proof);
    await expect(transfer()).rejects.toThrow();
    await expect(transfer("owner-user", otherProof)).rejects.toThrow("Only root");
    await expect(transfer("other-user", ownerProof)).rejects.toThrow();
    await expect(transfer("other-user", { delegation: "invalid" })).rejects.toThrow();
    grants.push(`agent.sessions.${session.id}.transfer`);
    await expect(transfer("root")).rejects.toThrow("non-root");
    await expect(transfer("missing")).rejects.toThrow("non-root");
    expect(await scope.getSession(surface, session.id, ownerProof)).toEqual(session);
    await scope.updateSession(surface, session.id, { approvalMode: "restricted" }, ownerProof);
    expect((await transfer()).approvalMode).toBe("restricted");
  }, {}, { userGrants: { root: grants, "other-user": ["agent.sessions.*"] } });
});

test("transfer rejects sessions with linked children, a parent or active work", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { project, session } = await createSession(scope);
    const transfer = (id: string) => scope.transferSession(surface, id, "other-user", rootProof);
    await expect(transfer("missing")).rejects.toThrow("not found");
    const child = await scope.createSession(surface, { projectId: project.id, parentSessionId: session.id, ...ownerProof });
    await expect(transfer(child.id)).rejects.toThrow("parent");
    await expect(transfer(session.id)).rejects.toThrow("children");
    await scope.updateSession(surface, child.id, { parentSessionId: null }, ownerProof);
    const turn = await send(scope, session.id, [{ type: "text", text: "in progress" }]);
    await expect(transfer(session.id)).rejects.toThrow("finish");
    const active = await controlled.waitForCall(0);
    await expect(transfer(session.id)).rejects.toThrow("finish");
    active.finish({ reason: "stop", text: "done" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, { userGrants: rootGrants });
});

test("an upload authorized before transfer cannot enqueue under a new owner", async () => {
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const pending = send(scope, session.id, [{ type: "file", mimeType: "text/plain", data: "YQ==" }]);
    await scope.transferSession(surface, session.id, "other-user", rootProof);
    await expect(pending).rejects.toThrow("ownership changed");
    expect(await scope.getSessionMessages(surface, session.id, otherProof)).toEqual([]);
  }, {}, { userGrants: rootGrants });
});

test("a delayed delete cannot remove the new owner's session", async () => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const pending = scope.deleteSession(surface, session.id, ownerProof);
    await entered.promise;
    const moved = await scope.transferSession(surface, session.id, "other-user", rootProof);
    resume.resolve();
    await expect(pending).rejects.toThrow("ownership changed");
    expect(await scope.getSession(surface, session.id, otherProof)).toEqual(moved);
  }, {}, {
    userGrants: rootGrants,
    async beforeEvent(envelope) {
      if (envelope.event !== "SessionDelete") return;
      entered.resolve();
      await resume.promise;
    },
  });
});
