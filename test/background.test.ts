import { expect, test } from "bun:test";
import { controlledInference, createSession, model, otherProof, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

test("opening a pre-interruption database preserves its messages", async () => {
  await withAgent(async ({ agent, scope, reopen }) => {
    const { session } = await createSession(scope);
    const original = agent.store.insertMessage({
      sessionId: session.id, ownerUserId: session.ownerUserId, caller: surface.caller,
      role: "user", kind: "user", parts: [{ type: "text", text: "Earlier message" }],
    });
    agent.store.db.exec("ALTER TABLE messages DROP COLUMN interruption_json");
    const restarted = await reopen();
    expect(await restarted.getSessionMessages(surface, session.id, ownerProof)).toEqual([original]);
    const sent = await restarted.sendInterruption!(surface, {
      sessionId: session.id, title: "A title", content: "An update", ...ownerProof,
    });
    const messages = await restarted.getSessionMessages(surface, session.id, ownerProof);
    expect(messages.find(m => m.id === sent.messageId)?.interruption).toEqual({ title: "A title", content: "An update" });
  });
});

test("titled interruptions require write access, interrupt a turn and survive forks and restarts", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope, reopen }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Start" }]);
    const active = await controlled.waitForCall(0);
    const notice = { title: "Report ready", content: "One warning.\nTwo checks passed." };
    const input = { sessionId: session.id, ...notice, ...ownerProof };
    for (const invalid of [{ title: "" }, { content: " " }, { delegation: undefined }, otherProof]) {
      await expect(scope.sendInterruption!(surface, { ...input, ...invalid })).rejects.toThrow();
    }
    expect(active.options.signal!.aborted).toBe(false);
    const done = Promise.withResolvers<string>();
    const sent = await scope.sendInterruption!(surface, input, {
      onDelta(delta) { if (delta.type === "finish") done.resolve(delta.outcome); },
    });
    expect((await turn.done).outcome).toBe("cancelled");
    const resumed = await controlled.waitForCall(1);
    expect(resumed.request.runId).toBe(sent.runId);
    const parts = [{ type: "text", text: notice.title + "\n" + notice.content }];
    expect(resumed.request.handoff?.entries.at(-1)).toMatchObject({ role: "user", untrusted: true, parts });
    resumed.finish({ reason: "stop", text: "Acknowledged" });
    expect(await done.promise).toBe("completed");
    const restarted = await reopen();
    const fork = await restarted.forkSession(surface, session.id, { ...ownerProof, upToMessageId: sent.messageId });
    for (const id of [session.id, fork.id]) {
      const history = await restarted.getSessionMessages(surface, id, ownerProof);
      expect(history[0].interruption).toBeUndefined();
      expect(history.filter(m => m.interruption)).toMatchObject([{
        role: "user", kind: "internal", untrusted: true, parts, interruption: notice,
      }]);
    }
  }, { [model.provider]: controlled.provider });
});

test("Bypass survives repeated background interrupts, including jobs started together", async () => {
  const controlled = controlledInference();
  let prompts = 0;
  await withAgent(async ({ scope, agent }) => {
    const { session } = await createSession(scope);
    await scope.updateSession(surface, session.id, { approvalMode: "bypass" }, ownerProof);
    await send(scope, session.id, [{ type: "text", text: "Start jobs" }]);
    let call = await controlled.waitForCall(0);
    const start = async (id: string) => {
      const result = await call.options.tools!.call(id, "lookup", {}, call.options.signal!);
      expect(result.isError).not.toBe(true);
      expect(prompts).toBe(0);
    };
    const finishJob = (jobId: string) =>
      agent.handleToolJobFinished("plugin:catalog", { jobId, status: "exited", exitCode: 0 });
    await start("one");
    await start("two");
    finishJob("one");
    call = await controlled.waitForCall(1);
    expect(call.request.handoff?.entries.at(-1)?.untrusted).toBe(true);
    await start("three");
    // Both notifications arrive before Agent can dispatch the next run.
    finishJob("two");
    finishJob("three");
    call = await controlled.waitForCall(2);
    await start("four");
    call.finish({ reason: "stop", text: "Waiting." });
    call = await controlled.waitForCall(3);
    await start("five");
    finishJob("four");
    call = await controlled.waitForCall(4);
    await start("six");
    call.finish({ reason: "stop", text: "Done." });
  }, { [model.provider]: controlled.provider }, {
    tools: { catalog: toolProvider("catalog", async (_call, req) => ({
      backgroundJobId: req.callId, content: [{ type: "text", text: "Started." }],
    })) },
    approveTools: true,
    afterEvent({ envelope }) { if (envelope.event === "AgentInteraction") prompts++; },
  });
});

for (const origin of ["shared", "untrusted", "owner"]) {
  test(`a job from a previous ${origin} turn cannot borrow Bypass from a later owner turn`, async () => {
    const controlled = controlledInference();
    let prompts = 0;
    await withAgent(async ({ scope, agent }) => {
      const { session } = await createSession(scope);
      await scope.updateSession(surface, session.id, { approvalMode: "bypass" }, ownerProof);
      const parts = [{ type: "text" as const, text: "Start job" }];
      await scope.sendMessage(surface, {
        sessionId: session.id, parts, ...(origin === "shared" ? otherProof : ownerProof), untrusted: origin === "untrusted",
      });
      const first = await controlled.waitForCall(0);
      await first.options.tools!.call("start", "lookup", {}, first.options.signal!);
      const initialPrompts = origin === "owner" ? 0 : 1;
      expect(prompts).toBe(initialPrompts);
      first.finish({ reason: "stop", text: "Waiting." });
      await send(scope, session.id, parts);
      await controlled.waitForCall(1);
      agent.handleToolJobFinished("plugin:catalog", { jobId: "old", status: "exited", exitCode: 0 });
      const next = await controlled.waitForCall(2);
      await next.options.tools!.call("check", "lookup", {}, next.options.signal!);
      expect(prompts).toBe(initialPrompts + 1);
      next.finish({ reason: "stop", text: "Done." });
    }, { [model.provider]: controlled.provider }, {
      tools: { catalog: toolProvider("catalog", async () => ({
        backgroundJobId: "old", content: [{ type: "text", text: "Started." }],
      })) },
      userGrants: { "other-user": ["agent.sessions.*"] },
      approveTools: true,
      afterEvent({ envelope }) { if (envelope.event === "AgentInteraction") prompts++; },
    });
  });
}

test("only the provider that yielded can interrupt the originating session, once", async () => {
  const controlled = controlledInference();
  const tools = { catalog: toolProvider("catalog", async () => ({
    backgroundJobId: "abc", content: [{ type: "text", text: "Job abc" }],
  })) };
  await withAgent(async ({ scope, agent }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Start job" }]);
    const { options } = await controlled.waitForCall(0);
    const result = await options.tools!.call("first", "lookup", {}, options.signal!);
    expect(result.isError).not.toBe(true);
    const end = { jobId: "abc", status: "exited", exitCode: 4 };
    agent.handleToolJobFinished("plugin:another", end);
    agent.handleToolJobFinished("plugin:catalog", { ...end, jobId: "def" });
    expect(options.signal!.aborted).toBe(false);
    agent.handleToolJobFinished("plugin:catalog", end);
    expect(options.signal!.aborted).toBe(true);
    await turn.done;
    const next = await controlled.waitForCall(1);
    agent.handleToolJobFinished("plugin:catalog", end);
    expect(next.options.signal!.aborted).toBe(false);
    const history = await scope.getSessionMessages(surface, session.id, ownerProof);
    const notices = history.filter(msg => msg.role === "user" && msg.kind === "internal");
    expect(notices).toMatchObject([{
      untrusted: true, parts: [{ type: "text", text: "Background lookup job abc finished (exit code 4)." }],
      interruption: {
        title: "Lookup job failed", level: "error", content: "Background lookup job abc finished (exit code 4).",
        source: { kind: "job", jobId: "abc", exitCode: 4 },
      },
    }]);
    next.finish({ reason: "stop", text: "Done." });
  }, { [model.provider]: controlled.provider }, { tools, approveTools: true });
});

test("stopping a background job retires its registration without interrupting the turn", async () => {
  const controlled = controlledInference();
  const tools = { catalog: toolProvider("catalog", async (_call, req) => ({
    ...(req.callId === "stop" ? { stoppedBackgroundJobId: "one" } : { backgroundJobId: req.callId }),
    content: [{ type: "text", text: "OK" }],
  })) };
  await withAgent(async ({ scope, agent }) => {
    const { session } = await createSession(scope);
    await send(scope, session.id, [{ type: "text", text: "Start jobs" }]);
    const call = await controlled.waitForCall(0);
    for (const id of ["one", "two", "stop"]) {
      await call.options.tools!.call(id, "lookup", {}, call.options.signal!);
    }
    expect(agent.store.db.query("SELECT job_id FROM background_tools").all()).toEqual([{ job_id: "two" }]);
    expect(call.options.signal!.aborted).toBe(false);
    call.finish({ reason: "stop", text: "Done." });
  }, { [model.provider]: controlled.provider }, { tools, approveTools: true });
});

test("a background tool can wake its idle session after Agent restarts", async () => {
  const controlled = controlledInference();
  const tools = { catalog: toolProvider("catalog", async () => ({
    backgroundJobId: "job-1", content: [{ type: "text", text: "Started." }],
  })) };
  await withAgent(async ({ scope, reopenAgent }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Run" }]);
    const call = await controlled.waitForCall(0);
    await call.options.tools!.call("start", "lookup", {}, call.options.signal!);
    call.finish({ reason: "stop", text: "Waiting." });
    await turn.done;
    const restarted = await reopenAgent();
    restarted.handleToolJobFinished("plugin:catalog", { jobId: "job-1", status: "timed_out", exitCode: null });
    const next = await controlled.waitForCall(1);
    const history = await restarted.scope().getSessionMessages(surface, session.id, ownerProof);
    expect(history.at(-1)?.parts).toEqual([{ type: "text", text: "Background lookup job job-1 finished (timed_out)." }]);
    next.finish({ reason: "stop", text: "Done." });
  }, { [model.provider]: controlled.provider }, { tools, approveTools: true });
});

test("a job can finish during ToolRun end hooks without losing its wakeup", async () => {
  const controlled = controlledInference();
  let complete: (() => void) | undefined;
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Run" }]);
    const call = await controlled.waitForCall(0);
    complete = () => agent.handleToolJobFinished("plugin:catalog", { jobId: "fast", status: "exited", exitCode: 0 });
    await call.options.tools!.call("start", "lookup", {}, call.options.signal!);
    expect(call.options.signal!.aborted).toBe(true);
    await turn.done;
    const next = await controlled.waitForCall(1);
    next.finish({ reason: "stop", text: "Done." });
  }, { [model.provider]: controlled.provider }, {
    tools: { catalog: toolProvider("catalog", async () => ({
      backgroundJobId: "fast", content: [{ type: "text", text: "Started." }],
    })) },
    approveTools: true,
    afterEvent({ envelope }) { if (envelope.event === "ToolRun") complete?.(); },
  });
});

test("moving a session keeps search together and suppresses old job wakeups", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope, dataDir }) => {
    const { session, project } = await createSession(scope);
    const destination = await scope.createProject(surface, { name: "New", workspaceDir: dataDir, ...ownerProof });
    const turn = await send(scope, session.id, [{ type: "text", text: "migrationneedle" }]);
    const first = await controlled.waitForCall(0);
    await expect(scope.updateProject(surface, project.id, { workspaceDir: dataDir }, ownerProof)).rejects.toThrow("finish");
    await first.options.tools!.call("start", "lookup", {}, first.options.signal!);
    expect(agent.store.db.query("SELECT job_id FROM background_tools").get()).toEqual({ job_id: "pending" });
    first.finish({ reason: "stop", text: "waiting" });
    await turn.done;
    await new Promise<void>(resolve => setImmediate(resolve)); // Let the queue worker leave the finished turn.
    await scope.updateSession(surface, session.id, { projectId: destination.id }, ownerProof);
    agent.handleToolJobFinished("plugin:catalog", { jobId: "pending", status: "exited", exitCode: 0 });
    expect(agent.store.db.query("SELECT * FROM queue").all()).toEqual([]);
    const search = (projectId: string) => scope.searchMessages(surface, { text: "migrationneedle", projectId, ...ownerProof });
    expect(await search(project.id)).toEqual([]);
    expect(await search(destination.id)).toHaveLength(1);
    await scope.deleteProject(surface, project.id, ownerProof);
    await expect(scope.deleteProject(surface, destination.id, otherProof)).rejects.toThrow("all sessions");
    expect(await scope.getSession(surface, session.id, ownerProof)).toBeTruthy();
  }, { [model.provider]: controlled.provider }, {
    tools: { catalog: toolProvider("catalog", async () => ({
      backgroundJobId: "pending", content: [{ type: "text", text: "Started" }],
    })) }, approveTools: true,
  });
});

test("a child that finishes before the spawn tool returns wakes its parent exactly once", async () => {
  const controlled = controlledInference();
  const provider = { caller: "plugin:spawn" };
  const tools = { spawn: toolProvider("spawn", async () => { throw new Error("Unexpected call"); }) };
  await withAgent(async ({ agent, scope }) => {
    const { session, project } = await createSession(scope);
    const parent = await send(scope, session.id, [{ type: "text", text: "Run a child" }]);
    const first = await controlled.waitForCall(0);
    const child = await scope.createSession(provider, {
      projectId: project.id, parentSessionId: session.id, parentRunId: parent.runId, model,
    });
    tools.spawn.invokeTool = async () => {
      const done = Promise.withResolvers<void>();
      const { runId } = await scope.sendMessage(provider, {
        sessionId: child.id, parentRunId: parent.runId, parts: [{ type: "text", text: "Quick task" }],
      }, { onDelta(delta) { if (delta.type === "finish") done.resolve(); } });
      const worker = await controlled.waitForCall(1);
      worker.finish({ reason: "stop", text: "Quick answer" });
      await done.promise;
      return { backgroundJobId: runId, content: [{ type: "text", text: "Spawned" }] };
    };
    await first.options.tools!.call("spawn-1", "lookup", {}, first.options.signal!);
    expect((await parent.done).outcome).toBe("cancelled");
    const next = await controlled.waitForCall(2);
    expect(JSON.stringify(next.request.handoff?.entries.at(-1))).toContain("Quick answer");
    const history = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(history.find(m => m.runId === next.request.runId && m.role === "user")?.interruption).toMatchObject({
      title: "Subagent completed", level: "success", content: "Quick answer",
      source: { kind: "subagent", sessionId: child.id, runId: controlled.calls[1].request.runId },
    });
    expect(agent.store.db.query("SELECT * FROM background_tools").all()).toEqual([]);

    const followup = await send(scope, child.id, [{ type: "text", text: "Separate user input" }]);
    (await controlled.waitForCall(3)).finish({ reason: "stop", text: "Separate response" });
    await followup.done;
    expect(next.options.signal!.aborted).toBe(false);
    next.finish({ reason: "stop", text: "Thanks" });
  }, { [model.provider]: controlled.provider }, {
    tools, approveTools: true, principalGrants: { [provider.caller]: ["agent.subagents.spawn"] },
  });
});
