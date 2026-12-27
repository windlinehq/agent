import { expect, test } from "bun:test";
import { controlledInference, createSession, model, otherProof, ownerProof, send, surface, withAgent, type PendingInference } from "./fixture";

type Handler = (text: string) => Promise<void>;
function register(call: PendingInference, handler?: Handler) {
  const opts = call.options as { registerSteer?: (handler?: Handler) => void };
  expect(opts.registerSteer).toBeFunction();
  opts.registerSteer!(handler);
}

test("steering keeps the current run and queued follow-up, including across reload and fork", async () => {
  const provider = controlledInference();
  await withAgent(async ({ scope, reopen }) => {
    const { session: { id } } = await createSession(scope);
    const current = await send(scope, id, [{ type: "text", text: "start" }]);
    const call = await provider.waitForCall(0);
    const received: string[] = [];
    register(call, async text => {
      received.push(text);
      call.options.onEvent!({ type: "text_delta", text: "after" });
    });
    const queued = await send(scope, id, [{ type: "text", text: "later" }]);
    call.options.onEvent!({ type: "text_delta", text: "before" });
    const state = () => scope.getSessionState(surface, id, ownerProof);
    expect(await state()).toMatchObject({ activeRunId: current.runId, canSteer: true });
    const steer = await scope.steerRun(surface, id, current.runId, { ...ownerProof, text: "adjust" });
    expect(steer.runId).toBe(current.runId);
    expect(received).toEqual(["adjust"]);
    expect(provider.calls).toHaveLength(1);
    expect(call.options.signal?.aborted).toBe(false);
    expect((await state()).queuedInputs.map(q => q.runId)).toEqual([queued.runId]);
    call.finish({ reason: "stop", text: "beforeafter" });
    expect((await current.done).outcome).toBe("completed");
    const next = await provider.waitForCall(1);
    expect(next.request.handoff!.entries.map(entry => entry.parts[0])).toEqual(
      ["start", "before", "adjust", "after", "later"].map(text => ({ type: "text", text })),
    );
    register(next, async text => { received.push(text); });
    await expect(scope.steerRun(surface, id, current.runId, { ...ownerProof, text: "stale" })).rejects.toThrow("not accepting");
    expect(received).toEqual(["adjust"]);
    next.finish({ reason: "stop", text: "done" });
    await queued.done;
    const restored = await reopen();
    const history = await restored.getSessionMessages(surface, id, ownerProof);
    expect(history.filter(m => m.runId === current.runId).map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(history.find(m => m.id === steer.messageId)).toMatchObject({ steer: true, runId: current.runId });
    const fork = await restored.forkSession(surface, id, ownerProof);
    expect((await restored.getSessionMessages(surface, fork.id, ownerProof)).find(m =>
      m.parts.some(p => p.type === "text" && p.text === "adjust"))).toMatchObject({ steer: true });
  }, { [model.provider]: provider.provider });
});

test("only an owner can steer a live, supported turn and failed input is never queued or recorded", async () => {
  const provider = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session: { id } } = await createSession(scope);
    const run = await send(scope, id, [{ type: "text", text: "start" }]);
    const call = await provider.waitForCall(0);
    const steer = (text: string) => scope.steerRun(surface, id, run.runId, { ...ownerProof, text });
    await expect(steer("unsupported")).rejects.toThrow("not accepting");
    let sends = 0;
    register(call, async () => { sends++; throw new Error("private provider response"); });
    expect(await scope.getSessionState(surface, id, otherProof)).not.toHaveProperty("canSteer");
    await expect(scope.steerRun(surface, id, run.runId, { ...otherProof, text: "unauthorized" })).rejects.toThrow("owner");
    await expect(steer(" ")).rejects.toThrow("non-empty");
    await expect(steer("failed")).rejects.toThrow("could not confirm");
    expect(sends).toBe(1);
    register(call, undefined);
    await expect(steer("retired")).rejects.toThrow("not accepting");
    expect((await scope.getSessionState(surface, id, ownerProof)).queuedInputs).toEqual([]);
    expect(await scope.getSessionMessages(surface, id, ownerProof)).toHaveLength(1);
    call.finish({ reason: "stop", text: "ok" });
    await run.done;
    register(call, async () => { sends++; });
    await expect(steer("late")).rejects.toThrow("not accepting");
    const untrusted = await send(scope, id, [{ type: "text", text: "untrusted" }], { untrusted: true });
    const next = await provider.waitForCall(1);
    expect(next.options).not.toHaveProperty("registerSteer");
    next.finish({ reason: "stop", text: "ok" });
    await untrusted.done;
    expect(sends).toBe(1);
  }, { [model.provider]: provider.provider }, { userGrants: { "other-user": ["agent.sessions.*", "inference.run"] } });
});

test("a pending steer excludes duplicates and a racing finish waits for acknowledgement", async () => {
  const provider = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session: { id } } = await createSession(scope);
    const run = await send(scope, id, [{ type: "text", text: "start" }]);
    const call = await provider.waitForCall(0);
    const ack = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    register(call, async () => { started.resolve(); await ack.promise; });
    const opts = { ...ownerProof, text: "adjust" };
    const first = scope.steerRun(surface, id, run.runId, opts);
    await started.promise;
    await expect(scope.steerRun(surface, id, run.runId, opts)).rejects.toThrow("Another steer");
    expect(await scope.getSessionMessages(surface, id, ownerProof)).toHaveLength(1);
    call.finish({ reason: "stop", text: "done" });
    await Bun.sleep(0);
    ack.resolve();
    const { messageId } = await first;
    await run.done;
    const history = await scope.getSessionMessages(surface, id, ownerProof);
    expect(history[1].id).toBe(messageId);
    expect(history[2].role).toBe("assistant");
  }, { [model.provider]: provider.provider });
});

test("cancellation releases a provider that never acknowledges a steer", async () => {
  const provider = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session: { id } } = await createSession(scope);
    const run = await send(scope, id, [{ type: "text", text: "start" }]);
    const call = await provider.waitForCall(0);
    const started = Promise.withResolvers<void>();
    const ack = Promise.withResolvers<void>();
    register(call, () => { started.resolve(); return ack.promise; });
    const pending = scope.steerRun(surface, id, run.runId, { ...ownerProof, text: "late" });
    await started.promise;
    const inactive = pending.catch(error => error);
    await scope.cancelRun(surface, id, run.runId, ownerProof);
    expect((await inactive).message).toContain("could not confirm");
    expect((await run.done).outcome).toBe("cancelled");
    ack.resolve();
    expect(await scope.getSessionMessages(surface, id, ownerProof)).toHaveLength(1);
  }, { [model.provider]: provider.provider });
});

test("steering applies context decorations and transforms without replacing the original transcript", async () => {
  const provider = controlledInference();
  let version = 1;
  await withAgent(async ({ scope }) => {
    const { session: { id } } = await createSession(scope);
    const run = await send(scope, id, [{ type: "text", text: "start" }]);
    const call = await provider.waitForCall(0);
    const received: string[] = [];
    register(call, async text => { received.push(text); });
    version++;
    const { messageId } = await scope.steerRun(surface, id, run.runId, { ...ownerProof, text: "originaltext" });
    expect(received).toEqual(["decorated\nfilteredtext"]);
    expect((await scope.getSessionMessages(surface, id, ownerProof)).at(-1)).toMatchObject({
      id: messageId, steer: true, parts: [{ type: "text", text: "originaltext" }],
    });
    expect(await scope.searchMessages(surface, { text: "originaltext", ...ownerProof })).toEqual([]);
    call.finish({ reason: "stop", text: "done" });
    await run.done;
  }, { [model.provider]: provider.provider }, { contextProvider: {
    async listTransformRules() {
      return { version, rules: version === 1 ? [] : [{ id: "mask", pattern: "originaltext", replace: "filteredtext" }] };
    },
    async buildSystemPrompt() { return { rendered: "Fixture", estimatedTokens: 2, sections: [], loadedFiles: [] }; },
    async decorateMessage() { return ["decorated"]; },
    async estimateTokens() { return 2; },
    async computeBudget() { return { shouldCompact: false, reservedOutputTokens: 100, targetHistoryTokens: 1000 }; },
  } });
});
