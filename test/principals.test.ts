import { expect, test } from "bun:test";
import { controlledInference, createSession, model, ownerProof, surface, withAgent } from "./fixture";

const service = "plugin:channel";
const sender = { caller: service + ":phone" };
const auth = { principalUserId: "owner-user" };
const parts = [{ type: "text" as const, text: "hello" }];

test("the exact nested caller, account pin and service grants are required on every channel call", async () => {
  const users: Record<string, string> = { [service]: "service", [sender.caller]: auth.principalUserId };
  const grants: string[] = [];
  await withAgent(async ({ scope }) => {
    const { session, project } = await createSession(scope);
    const read = async (caller = sender, principalUserId = auth.principalUserId) =>
      scope.getSession(caller, session.id, { principalUserId });
    await expect(read()).rejects.toThrow();
    grants.push(`agent.sessions.${session.id}.read`);
    expect(await read()).toEqual(session);
    await expect(read({ caller: service }, "service")).rejects.toThrow();
    await expect(read({ caller: service + ":unknown" })).rejects.toThrow();
    await expect(read(sender, "other-user")).rejects.toThrow();
    await expect(scope.sendMessage(sender, { ...auth, sessionId: session.id, parts })).rejects.toThrow();
    await expect(scope.sendMessage(sender, { ...auth, ...ownerProof, sessionId: session.id, parts })).rejects.toThrow();
    await expect(scope.createSession(sender, { ...auth, projectId: project.id, approvalMode: "bypass" })).rejects.toThrow();
    await expect(scope.createSession(sender, { ...auth, projectId: project.id, parentRunId: "run" })).rejects.toThrow();
    const remove = async () => scope.deleteSession(sender, session.id, { delegation: auth as unknown as string });
    await expect(remove()).rejects.toThrow();
    delete users[service];
    await expect(read()).rejects.toThrow();
    users[service] = "service";
    users[sender.caller] = "root";
    await expect(read(sender, "root")).rejects.toThrow();
    users[sender.caller] = "other-user";
    await expect(read()).rejects.toThrow();
    delete users[sender.caller];
    await expect(read()).rejects.toThrow();
  }, {}, { principalUsers: users, principalGrants: { [service]: grants } });
});

test("a principal cannot answer another caller's prompt or approve an untrusted run", async () => {
  const controlled = controlledInference();
  const other = { caller: service + ":other" };
  const users = { [service]: "service", [sender.caller]: auth.principalUserId, [other.caller]: auth.principalUserId };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    for (const [index, trusted] of [true, false].entries()) {
      const { runId } = await scope.sendMessage(sender, {
        ...auth, sessionId: session.id, parts, ...(trusted ? { untrusted: false } : {}),
      });
      const invocation = await controlled.waitForCall(index);
      const pending = scope.requestInteraction(surface, {
        sessionId: session.id, runId, kind: "approval", prompt: "Allow?", timeoutMs: 2000,
      });
      await Bun.sleep(0);
      const event = (await scope.getSessionState(sender, session.id, auth)).interactions![0]!;
      const response = { sessionId: session.id, runId, approved: true };
      expect(await scope.respondToInteraction(other, event.interactionId, { ...response, ...auth }))
        .toMatchObject({ accepted: false, reason: "unauthorized" });
      expect((await scope.respondToInteraction(sender, event.interactionId, { ...response, ...auth })).accepted).toBe(trusted);
      if (!trusted) await scope.respondToInteraction(surface, event.interactionId, { ...response, ...ownerProof });
      expect((await pending).approved).toBe(true);
      invocation.finish({ reason: "stop", text: "done" });
    }
  }, { [model.provider]: controlled.provider }, { principalUsers: users, principalGrants: { [service]: ["agent.sessions.*"] } });
});

test("detaching a principal prevents queued turns from starting", async () => {
  const controlled = controlledInference();
  const users: Record<string, string> = { [service]: "service", [sender.caller]: auth.principalUserId };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const input = { ...auth, sessionId: session.id, untrusted: false, parts, delivery: "queue" as const };
    await scope.sendMessage(sender, input);
    const invocation = await controlled.waitForCall(0);
    const finished = Promise.withResolvers<string>();
    const { runId } = await scope.sendMessage(sender, input, {
      onDelta(delta) { if (delta.type === "finish") finished.resolve(delta.outcome); },
    });
    delete users[sender.caller];
    invocation.finish({ reason: "stop", text: "done" });
    expect(await finished.promise).toBe("failed");
    expect((await scope.getRun(surface, runId, ownerProof))?.errorCode).toBe("permission_denied");
    await expect((async () => scope.getRun(sender, runId, auth))()).rejects.toThrow();
  }, { [model.provider]: controlled.provider }, { principalUsers: users, principalGrants: { [service]: ["agent.sessions.*"] } });
});
