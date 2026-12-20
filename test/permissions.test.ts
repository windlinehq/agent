import { expect, test } from "bun:test";
import { validateJsonSchema } from "@windline/core";
import type { EventEnd, BackgroundExecutionContext } from "@windline/sdk";
import plugin from "../src/index";
import { controlledInference, createSession, inference, model, otherProof, ownerProof, send, surface, toolProvider, background, withAgent } from "./fixture";

const projectAndSessionGrants = ["agent.projects.read", "agent.projects.write", "agent.sessions.create"];

test("denies project writes without the project write grant", async () => {
  await withAgent(async ({ scope }) => {
    const create = async () => scope.createProject(surface, { name: "Denied project", workspaceDir: process.cwd(), ...ownerProof });
    await expect(create()).rejects.toThrow();
    expect(await scope.listProjects(surface, ownerProof)).toEqual([]);
  }, {}, { userGrants: { "owner-user": ["agent.projects.read"] } });
});

test("checks the session owner's inference permission for a delegated writer", async () => {
  const otherGrants = ["inference.run"];
  let called = false;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    otherGrants.push(`agent.sessions.${session.id}.write`);
    const done = Promise.withResolvers<unknown>();
    await scope.sendMessage(surface, {
      sessionId: session.id, ...otherProof, parts: [{ type: "text", text: "write on another session" }],
    }, { onDelta(delta) { if (delta.type === "finish") done.resolve(delta); } });
    const result = await done.promise;
    expect(called).toBe(false);
    expect(result).toMatchObject({ outcome: "failed", errorCode: "permission_denied" });
  }, { [model.provider]: inference(async () => { called = true; return { reason: "stop", text: "answer" }; }) }, {
    userGrants: { "owner-user": projectAndSessionGrants, "other-user": otherGrants },
  });
});

test("checks both users at background dispatch and calls inference under the agent principal", async () => {
  const controlled = controlledInference();
  const ownerGrants = [...projectAndSessionGrants, "inference.run"];
  const otherGrants: string[] = [];
  const received: Array<{ caller: string; proof?: string }> = [];
  const provider = {
    ...controlled.provider,
    run: ((call, request, options) => {
      received.push({ caller: call.caller, proof: request.delegation });
      return controlled.provider.run(call, request, options);
    }) satisfies typeof controlled.provider.run,
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const write = `agent.sessions.${session.id}.write`;
    ownerGrants.push(write);
    otherGrants.push(write);
    const backgroundContext: BackgroundExecutionContext = {
      backgroundId: "test-job", grantId: "test-grant", backgroundOwnerUserId: "other-user",
      allowedPermissions: ["inference.run"],
    };
    const execute = async (context = backgroundContext) => {
      const done = Promise.withResolvers<unknown>();
      const turn = await scope.sendMessage(background, {
        sessionId: session.id, parts: [{ type: "text", text: "background input" }], backgroundContext: context, untrusted: true,
      }, { onDelta(delta) { if (delta.type === "finish") done.resolve(delta); } });
      return { ...turn, done: done.promise };
    };
    const denied = await execute();
    expect(await denied.done).toMatchObject({ outcome: "failed", errorCode: "permission_denied" });
    expect(received).toEqual([]);
    otherGrants.push("inference.run");
    const capped = await execute({ ...backgroundContext, deniedPermissions: ["inference.run"] });
    expect(await capped.done).toMatchObject({ outcome: "failed", errorCode: "permission_denied" });
    expect(received).toEqual([]);
    const allowed = await execute();
    const invocation = await controlled.waitForCall(0);
    expect(received).toEqual([{ caller: "plugin:windline-agent", proof: undefined }]);
    expect(invocation.request.handoff?.entries.find(({ id }) => id === allowed.messageId)?.untrusted).toBe(true);
    invocation.finish({ reason: "stop", text: "answer" });
    expect(await allowed.done).toMatchObject({ outcome: "completed" });
    expect(await scope.getRun(background, allowed.runId)).toMatchObject({
      backgroundId: backgroundContext.backgroundId, grantId: backgroundContext.grantId, backgroundOwnerUserId: "other-user",
    });
    const unrelated = async () => scope.getRun(surface, allowed.runId);
    await expect(unrelated()).rejects.toThrow();
  }, { [model.provider]: provider }, {
    userGrants: { "owner-user": ownerGrants, "other-user": otherGrants },
  });
});

test("checks both users' live tool grants after a ToolRun hook before dispatch", async () => {
  const finished = Promise.withResolvers<EventEnd>();
  const permission = "tools.catalog.lookup";
  const ownerGrants = [...projectAndSessionGrants, permission];
  const otherGrants = [permission];
  let invoked = false;
  const provider = toolProvider("catalog", async () => {
    invoked = true;
    return { content: [] };
  });
  const list = provider.listTools;
  provider.listTools = async (call) => (await list(call)).map((spec) => ({ ...spec, permission }));

  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const write = `agent.sessions.${session.id}.write`;
    ownerGrants.push(write);
    otherGrants.push(write);
    const tool = await scope.runToolInSession(background, {
      sessionId: session.id, toolName: "lookup", input: {},
      backgroundContext: { backgroundId: "test-job", grantId: "test-grant", backgroundOwnerUserId: "other-user", allowedPermissions: [permission] },
    });
    await finished.promise;
    expect(invoked).toBe(false);
    expect((await scope.getRun(surface, tool.runId, ownerProof))?.toolResult).toMatchObject({
      isError: true, errorCode: "TOOL_PERMISSION_DENIED",
    });
  }, {}, {
    userGrants: { "owner-user": ownerGrants, "other-user": otherGrants },
    tools: { catalog: provider },
    beforeEvent({ event }) {
      if (event === "ToolRun") otherGrants.splice(otherGrants.indexOf(permission), 1);
    },
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") finished.resolve(end);
    },
  });
});

test("a provisioned subagent tool can send input to a child using its active parent run", async () => {
  const controlled = controlledInference();
  const subagent = { caller: "plugin:test-subagent" };
  await withAgent(async ({ scope }) => {
    const { project, session } = await createSession(scope);
    const parent = await send(scope, session.id, [{ type: "text", text: "parent input" }]);
    const parentCall = await controlled.waitForCall(0);
    const child = await scope.createSession(subagent, {
      projectId: project.id, parentSessionId: session.id, parentRunId: parent.runId, model,
    });
    expect(child.ownerUserId).toBe(session.ownerUserId);
    const done = Promise.withResolvers<unknown>();
    const kickoff = await scope.sendMessage(subagent, {
      sessionId: child.id, parentRunId: parent.runId, parts: [{ type: "text", text: "child input" }],
    }, { onDelta(delta) { if (delta.type === "finish") done.resolve(delta); } });
    const childCall = await controlled.waitForCall(1);
    expect(childCall.request.handoff).toMatchObject({ sessionId: child.id, input: { fromEntryId: kickoff.messageId } });
    childCall.finish({ reason: "stop", text: "child answer" });
    expect(await done.promise).toMatchObject({ outcome: "completed" });
    parentCall.finish({ reason: "stop", text: "parent answer" });
    await parent.done;
  }, { [model.provider]: controlled.provider }, {
    principalGrants: { [subagent.caller]: ["agent.subagents.spawn"] },
    beforeEvent({ event, data }) {
      if (event === "SessionCreate") {
        expect(validateJsonSchema(plugin.eventSchemas["agent@1:SessionCreate"], data)).toEqual({ valid: true });
      }
    },
  });
});

test("follow-ups only reach active children spawned by the same provider for this parent", async () => {
  const controlled = controlledInference();
  const provider = { caller: "plugin:spawn" };
  const other = { caller: "plugin:other" };
  await withAgent(async ({ scope }) => {
    const { project, session } = await createSession(scope);
    const parent = await send(scope, session.id, [{ type: "text", text: "Work" }]);
    const first = await controlled.waitForCall(0);
    const child = await scope.createSession(provider, { projectId: project.id, parentRunId: parent.runId, model });
    const manual = await scope.createSession(surface, { projectId: project.id, parentSessionId: session.id, ...ownerProof });
    const parts = [{ type: "text" as const, text: "Follow up" }];
    const input = { sessionId: child.id, parentRunId: parent.runId, parts };
    await expect(scope.sendMessage(other, input)).rejects.toThrow("own subagent");
    await expect(scope.sendMessage(provider, { ...input, sessionId: manual.id })).rejects.toThrow("own subagent");

    const sibling = await scope.createSession(surface, { projectId: project.id, model, ...ownerProof });
    const unrelated = await send(scope, sibling.id, parts);
    const second = await controlled.waitForCall(1);
    await expect(scope.sendMessage(provider, { ...input, parentRunId: unrelated.runId })).rejects.toThrow("own subagent");
    await scope.updateSession(surface, child.id, { status: "archived" }, ownerProof);
    await expect(scope.sendMessage(provider, input)).rejects.toThrow("own subagent");
    expect(await scope.getSessionMessages(surface, child.id, ownerProof)).toEqual([]);
    first.finish({ reason: "stop", text: "Done" });
    second.finish({ reason: "stop", text: "Done" });
    await Promise.all([parent.done, unrelated.done]);
  }, { [model.provider]: controlled.provider }, {
    principalGrants: { [provider.caller]: ["agent.subagents.spawn"], [other.caller]: ["agent.subagents.spawn"] },
  });
});

test("a delegated reader can list and search a shared session through a separate caller", async () => {
  const grants: string[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    grants.push(`agent.sessions.${session.id}.read`);
    const turn = await send(scope, session.id, [{ type: "text", text: "searchable" }]);
    await turn.done;
    expect((await scope.getSession(surface, session.id, otherProof))?.id).toBe(session.id);
    const listed = await scope.listSessions(surface, otherProof);
    const hits = await scope.searchMessages(surface, { text: "searchable", ...otherProof });
    expect({ listed: listed.sessions.map(item => item.id), hits: hits.map(item => item.messageId) })
      .toEqual({ listed: [session.id], hits: [turn.messageId] });
  }, { [model.provider]: inference(async () => ({ reason: "stop", text: "answer" })) }, {
    userGrants: { "other-user": grants },
  });
});

test("personal background access cannot authorize a different owner or replace plugin write access", async () => {
  const grants = [...projectAndSessionGrants, "agent.background.own", "inference.run"];
  const service = ["agent.background.execute"];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const sendJob = async (backgroundOwnerUserId: string) => scope.sendMessage(background, {
      sessionId: session.id, parts: [{ type: "text", text: "job" }],
      backgroundContext: { backgroundId: "job", grantId: "grant", backgroundOwnerUserId, allowedPermissions: ["inference.run"] },
    });
    await expect(sendJob(session.ownerUserId)).rejects.toThrow();
    service.push(`agent.sessions.${session.id}.write`);
    await expect(sendJob("other-user")).rejects.toThrow();
  }, {}, {
    userGrants: { "owner-user": grants, "other-user": grants }, principalGrants: { [background.caller]: service },
  });
});

test.each(["inference.run", "agent.background.execute", "agent.background.own", "agent.sessions.*"])("revoking %s during background handoff prevents dispatch", async node => {
  const serviceGrants = ["agent.background.execute", "agent.sessions.*"];
  const grants = [...projectAndSessionGrants, "inference.run", "agent.background.own"];
  let calls = 0;
  const provider = inference(async () => {
    calls++;
    return { reason: "stop", text: "answer" };
  });
  provider.listModels = async () => {
    const target = grants.includes(node) ? grants : serviceGrants;
    const index = target.indexOf(node);
    if (index >= 0) target.splice(index, 1);
    return [];
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const done = Promise.withResolvers<unknown>();
    await scope.sendMessage(background, {
      sessionId: session.id, parts: [{ type: "text", text: "background input" }],
      backgroundContext: {
        backgroundId: "test-job", grantId: "test-grant", backgroundOwnerUserId: session.ownerUserId,
        allowedPermissions: ["inference.run"],
      },
    }, { onDelta(delta) { if (delta.type === "finish") done.resolve(delta); } });
    const result = await done.promise;
    expect(calls).toBe(0);
    expect(result).toMatchObject({ outcome: "failed", errorCode: "permission_denied" });
  }, { [model.provider]: provider }, {
    userGrants: { "owner-user": grants }, principalGrants: { [background.caller]: serviceGrants },
  });
});
