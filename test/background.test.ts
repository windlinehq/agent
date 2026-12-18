import { expect, test } from "bun:test";
import { controlledInference, createSession, model, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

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
    }]);
    next.finish({ reason: "stop", text: "Done." });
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
