import { expect, test } from "bun:test";
import type {
  AgentCompactEvent,
  CompactionPromptInput,
  CompactionReport,
  ComputeBudgetInput,
  ContextHandoff,
  ContextScopeProvider,
  EventEnd,
  InferenceRunResult,
  InferenceScopeProvider,
  ModelRef,
} from "@windline/sdk";
import {
  controlledInference,
  createSession,
  inference,
  model,
  ownerProof,
  otherProof,
  send,
  surface,
  toolProvider,
  withAgent,
} from "./fixture";

const summary = "Private summary of the earlier conversation.";
const prompt = "Summarize the earlier conversation.";
const overflow: InferenceRunResult = {
  reason: "error", text: "", error: { code: "context_overflow", message: "Context window exceeded.", retryable: false },
};
const contextProvider = {
  async buildSystemPrompt() { return { rendered: "Answer briefly.", estimatedTokens: 10, sections: [], loadedFiles: [] }; },
  async decorateMessage() { return []; },
  async listTransformRules() { return { version: 1, rules: [] }; },
  async estimateTokens() { return 10; },
  async computeBudget() { return { shouldCompact: false, targetHistoryTokens: 10, reservedOutputTokens: 100 }; },
  async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 10 }; },
} satisfies Pick<ContextScopeProvider, "buildSystemPrompt" | "decorateMessage" | "listTransformRules" | "estimateTokens" | "computeBudget" | "getCompactionPrompt">;

function withCapabilities(provider: InferenceScopeProvider, options: {
  modelRef?: ModelRef; contextWindow?: number; compacts?: boolean; exposesBoundary?: boolean; native?: boolean;
} = {}): InferenceScopeProvider {
  const { modelRef = model, contextWindow = 1000, compacts = false, exposesBoundary = compacts, native = false } = options;
  return {
    ...provider,
    async getCapabilities() {
      return {
        provider: modelRef.provider, label: "Test inference", supportsStreaming: true,
        supportsTools: true, supportsStructuredOutput: true, supportsImages: true,
        canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
        triggersOwnCompaction: compacts, exposesCompactionBoundary: exposesBoundary,
        supportsNativeCompaction: native,
      };
    },
    async listModels() {
      return [{ provider: modelRef.provider, id: modelRef.model, label: "Test model", supportsTools: true, contextWindow, maxOutputTokens: 100 }];
    },
  };
}

test("automatically compacts under the context budget and keeps the new input verbatim", async () => {
  const controlled = controlledInference();
  const budgets: ComputeBudgetInput[] = [];
  const events: EventEnd[] = [];
  let shouldCompact = false;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const old = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    const oldCall = await controlled.waitForCall(0);
    oldCall.finish({ reason: "stop", text: "old answer" });
    await old.done;
    const answerId = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!.id;

    shouldCompact = true;
    const next = await send(scope, session.id, [
      { type: "text", text: "new input" },
      { type: "file", data: "YQ==", mimeType: "text/plain" },
    ]);
    const summarizer = await controlled.waitForCall(1);
    expect(summarizer.request.handoff).toBeUndefined();
    expect(summarizer.request.systemPrompt).toBe(prompt);
    expect(summarizer.request.messages?.map(({ id }) => id)).toEqual([old.messageId, answerId]);
    expect(summarizer.options.tools).toBeUndefined();
    expect(budgets.at(-1)).toMatchObject({
      contextWindow: 1000, toolSchemaTokens: 10, attachmentTokens: 10, completionReserveTokens: 100,
    });
    expect((await scope.getSessionState(surface, session.id, ownerProof)).compacting).toBe(true);
    summarizer.finish({ reason: "stop", text: summary });

    const resumed = await controlled.waitForCall(2);
    expect(resumed.request.handoff?.entries).toMatchObject([
      { kind: "compaction", parts: [{ type: "compaction", summary, coversThroughMessageId: answerId }] },
      { id: next.messageId, parts: [{ type: "text", text: "new input" }, { type: "attachment_ref" }] },
    ]);
    expect(resumed.options.tools?.list().map(({ name }) => name)).toEqual(["lookup"]);
    resumed.finish({ reason: "stop", text: "answer" });
    await next.done;
    expect(events).toHaveLength(1);
    expect(events[0].envelope.data).toMatchObject({ trigger: "auto", messageCount: 2 });
    expect(events[0].result).toMatchObject({ trigger: "auto", coversThroughMessageId: answerId });
    expect(JSON.stringify(events)).not.toContain(summary);
  }, { [model.provider]: withCapabilities(controlled.provider) }, {
    contextProvider: {
      ...contextProvider,
      async computeBudget(_call, input) {
        budgets.push(input);
        return { shouldCompact, targetHistoryTokens: 10, reservedOutputTokens: 100 };
      },
    },
    tools: { catalog: toolProvider("catalog", async () => ({ content: [] })) },
    afterEvent(end) {
      if (end.envelope.event === "Compact") events.push(end);
    },
  });
});

test("uses the context budget decision when estimated tokens exceed the fallback threshold", async () => {
  const calls: string[] = [];
  const provider = withCapabilities(inference(async (_call, request) => {
    calls.push(request.handoff ? "turn" : "summary");
    return { reason: "stop", text: "answer" };
  }), { contextWindow: 200 });
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    expect((await first.done).outcome).toBe("completed");
    const next = await send(scope, session.id, [{ type: "text", text: "new input" }]);
    expect((await next.done).outcome).toBe("completed");
    expect(calls).toEqual(["turn", "turn"]);
  }, { [model.provider]: provider }, {
    contextProvider: {
      ...contextProvider,
      async estimateTokens() { return 45; },
    },
  });
});

for (const retryOverflows of [false, true]) {
  test(retryOverflows ? "fails if the one overflow retry also overflows" : "compacts and retries a context overflow once with the original run id", async () => {
    const controlled = controlledInference();
    const events: EventEnd[] = [];
    await withAgent(async ({ scope }) => {
      const { session } = await createSession(scope);
      const initial = await send(scope, session.id, [{ type: "text", text: "older input" }]);
      (await controlled.waitForCall(0)).finish({ reason: "stop", text: "older answer" });
      await initial.done;

      const turn = await send(scope, session.id, [{ type: "text", text: "keep this input" }]);
      const firstAttempt = await controlled.waitForCall(1);
      expect(firstAttempt.request.runId).toBe(turn.runId);
      firstAttempt.finish(overflow);
      const summarizer = await controlled.waitForCall(2);
      expect(summarizer.options.tools).toBeUndefined();
      expect(summarizer.request.messages?.map(({ id }) => id)).not.toContain(turn.messageId);
      summarizer.finish({ reason: "stop", text: summary });
      const retry = await controlled.waitForCall(3);
      expect(retry.request).toMatchObject({
        runId: turn.runId, handoff: { input: { fromEntryId: turn.messageId } },
      });
      expect(retry.request.handoff?.entries[0]?.parts).toMatchObject([{ type: "compaction", summary }]);
      retry.finish(retryOverflows ? overflow : { reason: "stop", text: "retry answer" });
      expect(await turn.done).toMatchObject(retryOverflows
        ? { outcome: "failed", errorCode: "context_overflow" }
        : { outcome: "completed" });
      expect(controlled.calls).toHaveLength(4);
      expect(events).toHaveLength(1);
      expect(events[0].envelope.data).toMatchObject({ trigger: "overflow" });
    }, { [model.provider]: withCapabilities(controlled.provider, { compacts: true, exposesBoundary: false }) }, {
      contextProvider,
      afterEvent(end) {
        if (end.envelope.event === "Compact") events.push(end);
      },
    });
  });
}

test("unstoppable provider auto-compaction suppresses proactive compaction but allows manual and overflow recovery", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "first answer" });
    await first.done;
    const second = await send(scope, session.id, [{ type: "text", text: "second input" }]);
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: "second answer" });
    await second.done;
    expect(controlled.calls).toHaveLength(2);

    const compact = scope.compactSession(surface, session.id, { delegation: ownerProof.delegation });
    const summaryCall = await controlled.waitForCall(2);
    summaryCall.finish({ reason: "stop", text: summary });
    expect(await compact).toMatchObject({ owner: "plugin", summary });
  }, { [model.provider]: withCapabilities(controlled.provider, { compacts: true, exposesBoundary: false }) }, {
    contextProvider: {
      ...contextProvider,
      async computeBudget() { return { shouldCompact: true, targetHistoryTokens: 1, reservedOutputTokens: 100 }; },
    },
  });
});

test("mid-turn provider compaction without a boundary bookmarks E_prev before the current turn", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope, agent }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "prior input" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "prior answer" });
    await first.done;
    const priorAnswer = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!;

    const current = await send(scope, session.id, [{ type: "text", text: "current input" }]);
    const call = await controlled.waitForCall(1);
    const report: CompactionReport = {
      owner: "harness", provider: model.provider, summary,
    } as CompactionReport;
    const streamedReport = { ...report, summary: "older summary" };
    call.options.onEvent?.({ type: "compaction", report: streamedReport });
    call.finish({ reason: "stop", text: "current answer", compactions: [report] });
    await current.done;
    expect(agent.store.db.query("SELECT owner, provider, covers_through_message_id, summary FROM compactions WHERE session_id = ?")
      .get(session.id)).toEqual({ owner: "harness", provider: model.provider, covers_through_message_id: priorAnswer.id, summary });

    const empty = await createSession(scope);
    const firstTurn = await send(scope, empty.session.id, [{ type: "text", text: "first-ever input" }]);
    const firstCall = await controlled.waitForCall(2);
    const unbookmarkable = { owner: "harness", provider: model.provider, summary: null } as CompactionReport;
    firstCall.options.onEvent?.({ type: "compaction", report: unbookmarkable });
    firstCall.finish({ reason: "stop", text: "first answer", compactions: [unbookmarkable] });
    await firstTurn.done;
    expect(agent.store.db.query("SELECT COUNT(*) AS count FROM compactions WHERE session_id = ?").get(empty.session.id))
      .toEqual({ count: 0 });
  }, { [model.provider]: withCapabilities(controlled.provider, { compacts: true, exposesBoundary: false }) });
});

test("persists a valid provider compaction emitted before run rejects", async () => {
  const controlled = controlledInference();
  let turns = 0;
  const provider = withCapabilities({
    ...controlled.provider,
    async run(_call, _request, options) {
      turns += 1;
      if (turns === 1) return controlled.provider.run(_call, _request, options);
      const report = { owner: "harness", provider: model.provider, summary } as CompactionReport;
      options?.onEvent?.({ type: "compaction", report });
      throw new Error("provider rejected after compaction");
    },
  }, { compacts: true, exposesBoundary: false });
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const prior = await send(scope, session.id, [{ type: "text", text: "prior input" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "prior answer" });
    await prior.done;
    const priorBoundary = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!.id;
    const current = await send(scope, session.id, [{ type: "text", text: "current input" }]);
    expect(await current.done).toMatchObject({ outcome: "failed" });
    expect(agent.store.db.query("SELECT trigger, summary, covers_through_message_id FROM compactions WHERE session_id = ?")
      .all(session.id)).toEqual([{ trigger: "provider", summary, covers_through_message_id: priorBoundary }]);
  }, { [model.provider]: provider });
});

test("rejects provider compaction reports missing an advertised exact boundary", async () => {
  const controlled = controlledInference();
  const provider = withCapabilities({
    ...controlled.provider,
    async run(_call, _request, options) {
      const report = { owner: "harness", provider: model.provider, summary } as CompactionReport;
      options?.onEvent?.({ type: "compaction", report });
      return { reason: "stop", text: "answer" };
    },
  }, { compacts: true, exposesBoundary: true });
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const current = await send(scope, session.id, [{ type: "text", text: "current input" }]);
    expect(await current.done).toMatchObject({ outcome: "completed" });
    expect(agent.store.db.query("SELECT COUNT(*) AS count FROM compactions WHERE session_id = ?").get(session.id))
      .toEqual({ count: 0 });
  }, { [model.provider]: provider });
});

test("does not trim earlier history when the new input alone exceeds the context window", async () => {
  const tooLarge = "x".repeat(8000);
  const provider = withCapabilities(inference(async (_call, request) => {
    if (!request.handoff) return { reason: "stop", text: summary };
    if (request.handoff.entries.some(({ parts }) => parts.some((part) => part.type === "text" && part.text === tooLarge))) {
      return overflow;
    }
    return { reason: "stop", text: "old answer" };
  }));
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "Earlier context.".repeat(10) }]);
    await initial.done;
    const oversized = await send(scope, session.id, [{ type: "text", text: tooLarge }]);
    expect(await oversized.done).toMatchObject({ outcome: "failed", errorCode: "context_overflow" });
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(messages.map(({ kind }) => kind)).not.toContain("compaction");
    expect(messages.map(({ id }) => id)).toContain(initial.messageId);
  }, { [model.provider]: provider }, {
    contextProvider: {
      ...contextProvider,
      async estimateTokens(_call, text) { return Math.ceil(text.length / 4); },
    },
  });
});

test("manual compaction holds new turns and uses a tool-free summarizer override", async () => {
  const turns = controlledInference();
  const summarizer = controlledInference();
  const override = { provider: "test-summarizer", model: "summary-model" };
  const events: EventEnd[] = [];
  const prompts: CompactionPromptInput[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    (await turns.waitForCall(0)).finish({ reason: "stop", text: "recent answer" });
    await initial.done;
    const instructions = "Keep decisions.";
    const compact = Promise.resolve(scope.compactSession(surface, session.id, { ...ownerProof, model: override, instructions }));
    void compact.catch(() => {});
    const summarizing = await summarizer.waitForCall(0);
    expect(summarizing.request).toMatchObject({ model: override.model, systemPrompt: prompt });
    expect(summarizing.options.tools).toBeUndefined();
    expect(prompts).toMatchObject([{ sessionId: session.id, instructions }]);

    const queued = await send(scope, session.id, [{ type: "text", text: "wait for the summary" }]);
    const state = await scope.getSessionState(surface, session.id, ownerProof);
    expect(state.compacting).toBe(true);
    expect(state.queuedInputs).toMatchObject([{ runId: queued.runId }]);
    expect(turns.calls).toHaveLength(1);
    summarizing.finish({ reason: "stop", text: summary });

    const result = await compact;
    expect(result).toMatchObject({ coversThroughMessageId: initial.messageId, summary });
    const resumed = await turns.waitForCall(1);
    expect(resumed.request.handoff?.entries).toMatchObject([
      { id: result.compactionId, kind: "compaction" },
      { role: "assistant", parts: [{ type: "text", text: "recent answer" }] },
      { id: queued.messageId },
    ]);
    resumed.finish({ reason: "stop", text: "answer" });
    await queued.done;
    expect(events).toHaveLength(1);
    expect(events[0].envelope.data).toMatchObject({ trigger: "manual", compactionId: result.compactionId, model: override });
    expect(events[0].result).toMatchObject({ trigger: "manual", coversThroughMessageId: initial.messageId });
    expect(JSON.stringify(events)).not.toContain(summary);
    expect(queued.queued).toBe(true);
  }, { [model.provider]: withCapabilities(turns.provider), [override.provider]: withCapabilities(summarizer.provider, { modelRef: override }) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt(_call, input) {
        prompts.push(input);
        return { systemPrompt: prompt, preserveRecentTokens: 10 };
      },
    },
    afterEvent(end) {
      if (end.envelope.event === "Compact") events.push(end);
    },
  });
});

test("manual compaction asks context for its budget even between turns", async () => {
  const budgets: ComputeBudgetInput[] = [];
  const provider = withCapabilities(inference(async (_call, request) => ({
    reason: "stop", text: request.handoff ? "answer" : summary,
  })));
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await initial.done;
    const turnBudgetCount = budgets.length;
    expect((await scope.compactSession(surface, session.id, ownerProof)).summary).toBe(summary);
    expect(budgets.slice(turnBudgetCount)).toContainEqual(expect.objectContaining({
      contextWindow: 1000, toolSchemaTokens: expect.any(Number), attachmentTokens: expect.any(Number), completionReserveTokens: 100,
    }));
  }, { [model.provider]: provider }, {
    contextProvider: {
      ...contextProvider,
      async computeBudget(_call, input) {
        budgets.push(input);
        return { shouldCompact: false, targetHistoryTokens: 10, reservedOutputTokens: 100 };
      },
    },
  });
});

test("manual compaction waiting for an active turn does not cover queued input", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const active = await send(scope, session.id, [{ type: "text", text: "active input" }]);
    const running = await controlled.waitForCall(0);
    const pending = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
    void pending.catch(() => {});
    const queued = await send(scope, session.id, [{ type: "text", text: "queued input" }]);
    running.finish({ reason: "stop", text: "active answer" });
    await active.done;
    const summarizing = await controlled.waitForCall(1);
    expect(summarizing.request.messages?.map(({ id }) => id)).not.toContain(queued.messageId);
    summarizing.finish({ reason: "stop", text: summary });
    await pending;
    const resumed = await controlled.waitForCall(2);
    expect(resumed.request.handoff?.input?.fromEntryId).toBe(queued.messageId);
    resumed.finish({ reason: "stop", text: "answer" });
    expect((await queued.done).outcome).toBe("completed");
  }, { [model.provider]: withCapabilities(controlled.provider) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
  });
});

test("native compaction receives instructions and persists readable and opaque harness reports", async () => {
  const controlled = controlledInference();
  const compactRequests: unknown[] = [];
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      compactRequests.push(request);
      const handoff = request.handoff;
      return {
        status: "compacted",
        report: {
          owner: "harness",
          provider: model.provider,
          coversThroughMessageId: handoff.entries.at(-1)!.id,
          summary: compactRequests.length === 1 ? summary : null,
        },
      };
    },
  };
  await withAgent(async ({ scope, agent }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "native source" }], {
      headers: { channel: "chat", sender: "alice" },
    });
    const turnCall = await controlled.waitForCall(0);
    const runHandoff = turnCall.request.handoff!;
    turnCall.finish({ reason: "stop", text: "native answer" });
    await turn.done;

    const readable = await scope.compactSession(surface, session.id, { instructions: "Keep decisions", delegation: ownerProof.delegation });
    expect(readable).toMatchObject({ owner: "harness", provider: model.provider, summary });
    expect(compactRequests[0]).toMatchObject({ trigger: "manual", instructions: "Keep decisions", model: model.model });
    const compactHandoff = (compactRequests[0] as { handoff: ContextHandoff }).handoff;
    expect(compactHandoff.input).toBeUndefined();
    expect(compactHandoff.entries[0]?.parts[0]).toEqual({ type: "text", text: "From alice" });
    const compactEntries = new Map(compactHandoff.entries.map(({ id, hash }) => [id, hash]));
    expect(runHandoff.entries.every(({ id, hash }) => compactEntries.get(id) === hash)).toBe(true);
    expect(compactHandoff.tools).toEqual(runHandoff.tools);
    expect(compactHandoff.systemPromptHash).toBe(runHandoff.systemPromptHash);
    const firstRow = agent.store.db.query("SELECT owner, provider, owner_plugin_id, summary FROM compactions WHERE id = ?")
      .get(readable.compactionId);
    expect(firstRow).toEqual({ owner: "harness", provider: model.provider, owner_plugin_id: null, summary });

    const opaque = await scope.compactSession(surface, session.id, { delegation: ownerProof.delegation });
    expect(opaque).toMatchObject({ owner: "harness", provider: model.provider, summary: null });
    const opaqueRow = agent.store.db.query("SELECT owner, provider, summary FROM compactions WHERE id = ?")
      .get(opaque.compactionId);
    expect(opaqueRow).toEqual({ owner: "harness", provider: model.provider, summary: null });
    expect(compactRequests).toHaveLength(2);
    expect(controlled.calls).toHaveLength(1);
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, {
    contextProvider: {
      ...contextProvider,
      async decorateMessage(_call, metadata) {
        return metadata.channel === "chat" ? [`From ${metadata.meta?.sender}`] : [];
      },
      async listTransformRules() {
        return { version: 2, rules: [{ id: "native-transform", targets: ["user"], pattern: "native source", replace: "filtered native source" }] };
      },
    },
    tools: { catalog: toolProvider("catalog", async () => ({ content: [] })) },
  });
});

test("run and compact handoffs agree when context@1 is absent", async () => {
  const controlled = controlledInference();
  let compactHandoff: ContextHandoff | undefined;
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      compactHandoff = request.handoff;
      return { status: "compacted", report: {
        owner: "harness", provider: model.provider,
        coversThroughMessageId: request.handoff.entries.at(-1)!.id, summary,
      } };
    },
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "without context provider" }]);
    const run = await controlled.waitForCall(0);
    run.finish({ reason: "stop", text: "answer" });
    await turn.done;
    const compact = await scope.compactSession(surface, session.id, ownerProof);
    const compactHashes = new Map(compactHandoff?.entries.map(({ id, hash }) => [id, hash]));
    expect(run.request.handoff!.entries.every(({ id, hash }) => compactHashes.get(id) === hash)).toBe(true);
    expect(compactHandoff?.tools).toEqual(run.request.handoff!.tools);
    expect(compactHandoff?.systemPromptHash).toBe(run.request.handoff!.systemPromptHash);
    expect(compact.owner).toBe("harness");
  }, { [model.provider]: withCapabilities(provider, { native: true }) });
});

test("automatic native compaction excludes and cannot bookmark the pending turn input", async () => {
  const controlled = controlledInference();
  const requests: Array<{ handoff: ContextHandoff; reportBoundary?: string }> = [];
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      const boundary = request.handoff.entries.at(-1)!.id;
      requests.push({ handoff: request.handoff, reportBoundary: boundary });
      return { status: "compacted", report: { owner: "harness", provider: model.provider, coversThroughMessageId: boundary, summary } };
    },
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "prior turn" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "prior answer" });
    await first.done;
    const current = await send(scope, session.id, [{ type: "text", text: "pending turn" }]);
    const active = await controlled.waitForCall(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.handoff.previous?.runId).toBe(first.runId);
    expect(requests[0]!.handoff.input).toBeUndefined();
    expect(requests[0]!.handoff.entries.some((entry) => entry.id === current.messageId)).toBe(false);
    expect(requests[0]!.reportBoundary).not.toBe(current.messageId);
    active.finish({ reason: "stop", text: "current answer" });
    await current.done;
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, {
    contextProvider: {
      ...contextProvider,
      async computeBudget() { return { shouldCompact: true, targetHistoryTokens: 0, reservedOutputTokens: 100 }; },
    },
  });
});

test("queued turn auto-compaction excludes an interrupt that overtook it", async () => {
  const controlled = controlledInference();
  const nativeHandoffs: ContextHandoff[] = [];
  let budgetCalls = 0;
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      nativeHandoffs.push(request.handoff);
      const boundary = request.handoff.entries.at(-1)!.id;
      return { status: "compacted", report: { owner: "harness", provider: model.provider, coversThroughMessageId: boundary, summary } };
    },
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const active = await send(scope, session.id, [{ type: "text", text: "active" }]);
    await controlled.waitForCall(0);
    const queued = await send(scope, session.id, [{ type: "text", text: "queued protected input" }]);
    const interrupt = await send(scope, session.id, [{ type: "text", text: "overtaking interrupt" }], { delivery: "interrupt" });
    expect((await active.done).outcome).toBe("cancelled");
    const interruptRun = await controlled.waitForCall(1);
    interruptRun.finish({ reason: "stop", text: "interrupt answer" });
    await interrupt.done;
    const queuedRun = await controlled.waitForCall(2);
    expect(nativeHandoffs).toHaveLength(1);
    expect(nativeHandoffs[0]!.entries.map(({ id }) => id)).not.toContain(queued.messageId);
    expect(nativeHandoffs[0]!.entries.map(({ id }) => id)).not.toContain(interrupt.messageId);
    expect(nativeHandoffs[0]!.entries.some(({ id }) => id === queued.messageId)).toBe(false);
    queuedRun.finish({ reason: "stop", text: "queued answer" });
    await queued.done;
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, {
    contextProvider: {
      ...contextProvider,
      async computeBudget() {
        budgetCalls += 1;
        return { shouldCompact: budgetCalls >= 3, targetHistoryTokens: 0, reservedOutputTokens: 100 };
      },
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
  });
});

test("rewind waits for an in-flight native compaction and leaves its marker reverted", async () => {
  const controlled = controlledInference();
  const started = Promise.withResolvers<void>();
  const finishCompact = Promise.withResolvers<void>();
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      started.resolve();
      await finishCompact.promise;
      return {
        status: "compacted",
        report: { owner: "harness", provider: model.provider, coversThroughMessageId: request.handoff.entries[0]!.id, summary },
      };
    },
  };
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "keep this input" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "later answer" });
    await first.done;
    const compaction = scope.compactSession(surface, session.id, ownerProof);
    await started.promise;
    const rewind = scope.rewindSession(surface, session.id, first.messageId, ownerProof);
    finishCompact.resolve();
    await compaction;
    const result = await rewind;
    expect(result.revertedMessageIds.length).toBeGreaterThan(0);
    expect(agent.store.db.query("SELECT reverted FROM messages WHERE session_id = ? AND kind = 'compaction'").get(session.id))
      .toEqual({ reverted: 1 });
    const next = await send(scope, session.id, [{ type: "text", text: "after rewind" }]);
    const turn = await controlled.waitForCall(1);
    expect(turn.request.handoff?.entries.map(({ parts }) => parts)).toMatchObject([
      [{ type: "text", text: "keep this input" }],
      [{ type: "text", text: "after rewind" }],
    ]);
    turn.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, { contextProvider });
});

test("unavailable and invalid native compaction reports fall back to a readable plugin summary", async () => {
  for (const invalid of [false, true]) {
    const controlled = controlledInference();
    const provider: InferenceScopeProvider = {
      ...controlled.provider,
      async compact(_call, request) {
        if (!invalid) return { status: "unavailable" };
        return {
          status: "compacted",
          report: {
            owner: "harness", provider: "wrong-provider",
            coversThroughMessageId: request.handoff.entries.at(-1)!.id, summary,
          },
        };
      },
    };
    await withAgent(async ({ scope, agent }) => {
      const { session } = await createSession(scope);
      const turn = await send(scope, session.id, [{ type: "text", text: "fallback source" }]);
      (await controlled.waitForCall(0)).finish({ reason: "stop", text: "fallback answer" });
      await turn.done;
      const pending = scope.compactSession(surface, session.id, { instructions: "Preserve details", delegation: ownerProof.delegation });
      const summarizer = await controlled.waitForCall(1);
      expect(summarizer.request.messages).toBeDefined();
      summarizer.finish({ reason: "stop", text: summary });
      const result = await pending;
      expect(result).toMatchObject({ owner: "plugin", ownerPluginId: "windline-agent", summary });
      expect(agent.store.db.query("SELECT owner, provider, owner_plugin_id, summary FROM compactions WHERE id = ?")
        .get(result.compactionId)).toEqual({ owner: "plugin", provider: null, owner_plugin_id: "windline-agent", summary });
    }, { [model.provider]: withCapabilities(provider, { native: true }) }, { contextProvider });
  }
});

test("a Compact pre-check can reject manual compaction before inference or persistence", async () => {
  const providerCalls: string[] = [];
  let compactCalls = 0;
  const provider = withCapabilities({
    ...inference(async (_call, request) => {
    providerCalls.push(request.handoff ? "turn" : "summary");
    return { reason: "stop", text: "answer" };
    }),
    async compact() { compactCalls += 1; return { status: "unavailable" as const }; },
  }, { native: true });
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await initial.done;
    await expect(scope.compactSession(surface, session.id, ownerProof)).rejects.toThrow();
    expect(providerCalls).toEqual(["turn"]);
    expect(compactCalls).toBe(0);
    expect((await scope.getSessionMessages(surface, session.id, ownerProof)).map(({ kind }) => kind))
      .not.toContain("compaction");
    expect((await scope.getSessionState(surface, session.id, ownerProof)).compacting).toBe(false);
  }, { [model.provider]: provider }, {
    contextProvider,
    beforeEvent({ event }, options) {
      if (event !== "Compact") return;
      expect(options?.editableFields).toEqual(["/model"]);
      return false;
    },
  });
});

test("interrupting the summarizer does not persist its partial summary", async () => {
  const started = Promise.withResolvers<void>();
  const provider = withCapabilities(inference(async (_call, request, options) => {
    if (request.handoff) return { reason: "stop", text: "answer" };
    const signal = options?.signal;
    if (!signal) throw new Error("Expected a compaction abort signal.");
    const stopped = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => stopped.resolve(), { once: true });
    started.resolve();
    await stopped.promise;
    options?.onEvent?.({ type: "finish", reason: "cancelled" });
    return { reason: "cancelled", text: "partial summary" };
  }));
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await initial.done;
    const pending = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
    const outcome = pending.then(() => "completed", () => "cancelled");
    await started.promise;
    await scope.interruptSession(surface, session.id, ownerProof);
    const result = await outcome;
    expect((await scope.getSessionMessages(surface, session.id, ownerProof)).map(({ kind }) => kind))
      .not.toContain("compaction");
    expect(result).toBe("cancelled");
  }, { [model.provider]: provider }, { contextProvider });
});

test("a second compaction replaces the previous summary in the next handoff", async () => {
  const controlled = controlledInference();
  let preserveRecentTokens = 10;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "old answer" });
    await initial.done;
    const answerId = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!.id;

    const first = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
    void first.catch(() => {});
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: "First summary." });
    expect((await first).coversThroughMessageId).toBe(initial.messageId);

    preserveRecentTokens = 0;
    const second = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
    void second.catch(() => {});
    (await controlled.waitForCall(2)).finish({ reason: "stop", text: "Second summary." });
    const latest = await second;
    expect(latest.coversThroughMessageId).toBe(answerId);

    const next = await send(scope, session.id, [{ type: "text", text: "next input" }]);
    const run = await controlled.waitForCall(3);
    expect(run.request.handoff?.entries.map(({ id }) => id)).toEqual([latest.compactionId, next.messageId]);
    run.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: withCapabilities(controlled.provider) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens }; },
    },
  });
});

test("applies input transforms before sending history to the summarizer", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "redact-me" }]);
    const original = await controlled.waitForCall(0);
    expect(JSON.stringify(original.request.handoff)).not.toContain("redact-me");
    original.finish({ reason: "stop", text: "old answer" });
    await initial.done;

    const compact = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
    void compact.catch(() => {});
    const summarizing = await controlled.waitForCall(1);
    expect(JSON.stringify(summarizing.request.messages)).toContain("filtered-text");
    expect(JSON.stringify(summarizing.request.messages)).not.toContain("redact-me");
    summarizing.finish({ reason: "stop", text: summary });
    await compact;
  }, { [model.provider]: withCapabilities(controlled.provider) }, {
    contextProvider: {
      ...contextProvider,
      async listTransformRules() {
        return { version: 1, rules: [{ id: "filter-input", targets: ["user"], pattern: "redact-me", replace: "filtered-text" }] };
      },
    },
  });
});

test("deduplicates provider reports across the stream and result and replays the summary after switching providers", async () => {
  const primary = controlledInference();
  const alternate = controlledInference();
  const nextModel = { provider: "alternate-inference", model: "alternate-model" };
  const events: EventEnd[] = [];
  await withAgent(async ({ agent, scope, reopen }) => {
    const { session } = await createSession(scope);
    const previous = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    (await primary.waitForCall(0)).finish({ reason: "stop", text: "recent answer" });
    await previous.done;
    const current = await send(scope, session.id, [{ type: "text", text: "current input" }]);
    const call = await primary.waitForCall(1);
    expect(call.request.handoff?.input?.fromEntryId).toBe(current.messageId);
    const report: CompactionReport = {
      owner: "harness", provider: model.provider,
      summary, coversThroughMessageId: previous.messageId, tokensBefore: 150, tokensAfter: 32,
    };
    call.options.onEvent?.({ type: "compaction", report });
    call.finish({ reason: "stop", text: "current answer", compactions: [report] });
    expect((await current.done).outcome).toBe("completed");

    const records = agent.store.db.query("SELECT trigger, summary FROM compactions WHERE session_id = ?").all(session.id);
    expect(records).toEqual([{ trigger: "provider", summary }]);
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    const saved = messages.filter(({ kind }) => kind === "compaction");
    expect(saved).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0].envelope.data).toMatchObject({ trigger: "provider", compactionId: saved[0].id });
    expect(events[0].result).toMatchObject({
      trigger: "provider", compactionId: saved[0].id, coversThroughMessageId: previous.messageId, tokensBefore: 150, tokensAfter: 32,
    });
    expect(JSON.stringify(events)).not.toContain(summary);

    const restarted = await reopen();
    await restarted.setSessionModel(surface, session.id, nextModel, ownerProof);
    const next = await send(restarted, session.id, [{ type: "text", text: "next input" }]);
    const replay = await alternate.waitForCall(0);
    expect(replay.request.handoff?.entries).toMatchObject([
      { id: saved[0].id, kind: "compaction", parts: [{ type: "compaction", summary }] },
      { role: "assistant", parts: [{ type: "text", text: "recent answer" }] },
      { id: current.messageId },
      { role: "assistant", parts: [{ type: "text", text: "current answer" }] },
      { id: next.messageId },
    ]);
    replay.finish({ reason: "stop", text: "next answer" });
    await next.done;
  }, {
    [model.provider]: withCapabilities(primary.provider, { compacts: true }),
    [nextModel.provider]: withCapabilities(alternate.provider, { modelRef: nextModel }),
  }, {
    contextProvider,
    beforeEvent({ event, data }, options) {
      if (event === "Compact" && (data as AgentCompactEvent).trigger === "provider") expect(options?.editableFields).toEqual([]);
    },
    afterEvent(end) {
      if (end.envelope.event === "Compact") events.push(end);
    },
  });
});

test("manual compaction checks the session owner's inference grant for a delegated writer", async () => {
  const owner = ["agent.projects.write", "agent.sessions.create", "inference.run"];
  const writer = ["inference.run"];
  let summaries = 0;
  const provider = inference(async (_call, request) => {
    if (request.messages) summaries++;
    return { reason: "stop", text: "answer" };
  });
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    expect(await turn.done).toMatchObject({ outcome: "completed" });
    owner.pop();
    writer.push(`agent.sessions.${session.id}.write`);
    const compact = scope.compactSession(surface, session.id, otherProof);
    await expect(compact).rejects.toThrow();
    expect(summaries).toBe(0);
  }, { [model.provider]: withCapabilities(provider) }, {
    contextProvider, userGrants: { "owner-user": owner, "other-user": writer },
  });
});

test("compaction preserves untrusted input when replaying it to inference", async () => {
  const provider = inference(async (_call, request) => {
    if (request.messages) replay = request.messages.find(message => message.role === "user");
    return { reason: "stop", text: "answer" };
  });
  let replay: unknown;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "external input" }], { untrusted: true });
    await turn.done;
    await scope.compactSession(surface, session.id, ownerProof);
    expect(replay).toMatchObject({ id: turn.messageId, untrusted: true });
  }, { [model.provider]: withCapabilities(provider) }, { contextProvider });
});

test("turn and compaction token estimates keep transcript bodies out of context", async () => {
  const estimates: string[] = [];
  const provider = inference(async () => ({ reason: "stop", text: "private answer" }));
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "private input" }]);
    await turn.done;
    await scope.compactSession(surface, session.id, ownerProof);
    expect(estimates.filter(text => /private (input|answer)/.test(text))).toEqual([]);
  }, { [model.provider]: withCapabilities(provider) }, {
    contextProvider: {
      ...contextProvider,
      async estimateTokens(_call, text) { estimates.push(text); return 10; },
    },
  });
});

test("a fork keeps messages covered by the source summary out of the handoff", async () => {
  const provider = inference(async (_call, request) => {
    if (request.handoff) entries = request.handoff.entries.map(entry => entry.parts);
    return { reason: "stop", text: request.messages ? summary : "old answer" };
  });
  let entries: unknown[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "covered input" }]);
    await first.done;
    const compact = await scope.compactSession(surface, session.id, ownerProof);
    expect(compact.coversThroughMessageId).toBe(first.messageId);
    const fork = await scope.forkSession(surface, session.id, ownerProof);
    const next = await send(scope, fork.id, [{ type: "text", text: "fork input" }]);
    await next.done;
    expect(entries).toMatchObject([
      [{ type: "compaction", summary }],
      [{ type: "text", text: "old answer" }],
      [{ type: "text", text: "fork input" }],
    ]);
  }, { [model.provider]: withCapabilities(provider) }, { contextProvider });
});

test("compacting the summary alone cannot discard the preserved conversation tail", async () => {
  const provider = inference(async (_call, request) => {
    if (request.handoff) ids = request.handoff.entries.map(entry => entry.id);
    return { reason: "stop", text: request.messages ? summary : "preserved answer" };
  });
  let ids: string[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await first.done;
    const answer = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!;
    const compact = await scope.compactSession(surface, session.id, ownerProof);
    expect(compact.coversThroughMessageId).toBe(first.messageId);
    // With no new history, declining another compaction also preserves the tail.
    try {
      await scope.compactSession(surface, session.id, ownerProof);
    } catch {
      // The next handoff must retain the answer in either case.
    }
    const next = await send(scope, session.id, [{ type: "text", text: "new input" }]);
    expect(await next.done).toMatchObject({ outcome: "completed" });
    expect(ids.slice(1)).toEqual([answer.id, next.messageId]);
  }, { [model.provider]: withCapabilities(provider) }, { contextProvider });
});

test("overflow after auto compaction retries with the replacement summary at the same boundary", async () => {
  let turns = 0;
  let summaries = 0;
  let retry: unknown;
  const provider = inference(async (_call, request) => {
    if (request.messages) return { reason: "stop", text: ++summaries === 1 ? "automatic summary" : "short summary" };
    turns++;
    if (turns === 2) return overflow;
    if (turns === 3) retry = request.handoff?.entries[0]?.parts;
    return { reason: "stop", text: "answer" };
  });
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await first.done;
    const next = await send(scope, session.id, [{ type: "text", text: "new input" }]);
    expect(await next.done).toMatchObject({ outcome: "completed" });
    expect(summaries).toBe(2);
    expect(retry).toMatchObject([{ type: "compaction", summary: "short summary" }]);
  }, { [model.provider]: withCapabilities(provider) }, {
    contextProvider: {
      ...contextProvider,
      async computeBudget() {
        return { shouldCompact: turns > 0, targetHistoryTokens: 10, reservedOutputTokens: 100 };
      },
    },
  });
});

test("overflow replaces an opaque provider marker with the persisted readable summary", async () => {
  let turns = 0;
  let retryEntries: unknown;
  let opaqueId: string | undefined;
  const provider = inference(async (_call, request, options) => {
    if (request.messages) return { reason: "stop", text: summary };
    turns += 1;
    if (turns === 2) {
      const report = { owner: "harness", provider: model.provider, summary: null } as CompactionReport;
      options?.onEvent?.({ type: "compaction", report });
      return overflow;
    }
    if (turns === 3) retryEntries = request.handoff?.entries;
    return { reason: "stop", text: "answer" };
  });
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await first.done;
    const next = await send(scope, session.id, [{ type: "text", text: "overflowing input" }]);
    expect(await next.done).toMatchObject({ outcome: "completed" });
    const records = agent.store.db.query("SELECT id, trigger, summary FROM compactions WHERE session_id = ?").all(session.id) as
      Array<{ id: string; trigger: string; summary: string | null }>;
    opaqueId = records[0]?.id;
    expect(records).toEqual([{ id: opaqueId, trigger: "overflow", summary }]);
    expect((retryEntries as { id: string; parts: { type: string; summary?: string }[] }[])[0]).toMatchObject({
      id: opaqueId, parts: [{ type: "compaction", summary }],
    });
    expect(opaqueId).toBeTruthy();
  }, { [model.provider]: withCapabilities(provider, { compacts: true, exposesBoundary: false }) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
      async computeBudget() { return { shouldCompact: false, targetHistoryTokens: 0, reservedOutputTokens: 100 }; },
    },
  });
});

test("rejects an exact current-input provider boundary on a later turn and preserves it through overflow recovery", async () => {
  let turnCount = 0;
  let retryEntries: string[] = [];
  const controlled = controlledInference();
  const provider = withCapabilities({
    ...controlled.provider,
    async run(_call, request, options) {
      if (request.messages) return { reason: "stop", text: summary };
      turnCount += 1;
      if (turnCount === 2) {
        const inputId = request.handoff!.input!.fromEntryId;
        options?.onEvent?.({ type: "compaction", report: {
          owner: "harness", provider: model.provider, coversThroughMessageId: inputId, summary,
        } });
        return overflow;
      }
      if (turnCount === 3) retryEntries = request.handoff!.entries.map(({ id }) => id);
      return { reason: "stop", text: "answer" };
    },
  }, { compacts: true });
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "prior input" }]);
    await first.done;
    const second = await send(scope, session.id, [{ type: "text", text: "protected input" }]);
    expect(await second.done).toMatchObject({ outcome: "completed" });
    expect(retryEntries).toContain(second.messageId);
    const persisted = agent.store.db.query("SELECT covers_through_message_id FROM compactions WHERE session_id = ?")
      .all(session.id) as Array<{ covers_through_message_id: string }>;
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.covers_through_message_id).not.toBe(second.messageId);
  }, { [model.provider]: provider }, {
    contextProvider: {
      ...contextProvider,
      async computeBudget() { return { shouldCompact: false, targetHistoryTokens: 0, reservedOutputTokens: 100 }; },
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
  });
});

test("serializes rewind hooks before both plugin and native compaction", async () => {
  for (const native of [false, true]) {
    const controlled = controlledInference();
    const hookStarted = Promise.withResolvers<void>();
    const releaseHook = Promise.withResolvers<void>();
    let compactInput = "";
    const provider: InferenceScopeProvider = {
      ...controlled.provider,
      async compact(_call, request) {
        compactInput = JSON.stringify(request.handoff);
        return { status: "compacted", report: {
          owner: "harness", provider: model.provider,
          coversThroughMessageId: request.handoff.entries[0]!.id, summary,
        } };
      },
    };
    await withAgent(async ({ agent, scope }) => {
      const { session } = await createSession(scope);
      const first = await send(scope, session.id, [{ type: "text", text: "rewind target" }]);
      (await controlled.waitForCall(0)).finish({ reason: "stop", text: "reverted answer" });
      await first.done;
      const second = await send(scope, session.id, [{ type: "text", text: "reverted question" }]);
      (await controlled.waitForCall(1)).finish({ reason: "stop", text: "reverted response" });
      await second.done;

      const rewind = scope.rewindSession(surface, session.id, second.messageId, ownerProof);
      await hookStarted.promise;
      const compact = scope.compactSession(surface, session.id, ownerProof);
      expect(controlled.calls).toHaveLength(2);
      releaseHook.resolve();
      await rewind;
      if (!native) {
        const summarizer = await controlled.waitForCall(2);
        expect(JSON.stringify(summarizer.request.messages)).not.toContain("reverted response");
        summarizer.finish({ reason: "stop", text: summary });
      }
      await compact;
      expect(compactInput).not.toContain("reverted response");
      const activeRows = agent.store.db.query("SELECT id FROM messages WHERE session_id = ? AND reverted = 0 AND kind = 'compaction'")
        .all(session.id) as Array<{ id: string }>;
      for (const row of activeRows) {
        const marker = agent.store.getMessageRow(row.id, session.id)!;
        expect(marker.parts_json).not.toContain("reverted response");
      }
    }, { [model.provider]: withCapabilities(provider, { native }) }, {
      contextProvider,
      beforeEvent({ event }) {
        if (event !== "SessionRewind") return;
        hookStarted.resolve();
        return releaseHook.promise.then(() => undefined);
      },
    });
  }
});

test("manual compaction registered before initialization is cancelled by immediate close", async () => {
  const controlled = controlledInference();
  let compactCalls = 0;
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact() { compactCalls += 1; return { status: "unavailable" }; },
  };
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "close race source" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
    await turn.done;
    const pending = scope.compactSession(surface, session.id, ownerProof);
    const closed = agent.close();
    await expect(pending).rejects.toThrow();
    await closed;
    expect(compactCalls).toBe(0);
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, { contextProvider });
});

test("abort during native handoff construction prevents compact dispatch", async () => {
  const controlled = controlledInference();
  const decorationStarted = Promise.withResolvers<void>();
  const releaseDecoration = Promise.withResolvers<void>();
  let nativeCalls = 0;
  let compactionStarted = false;
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact() { nativeCalls += 1; return { status: "unavailable" }; },
  };
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "handoff cancellation" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
    await turn.done;
    compactionStarted = true;
    const pending = scope.compactSession(surface, session.id, ownerProof);
    await decorationStarted.promise;
    const closing = agent.close();
    releaseDecoration.resolve();
    await expect(pending).rejects.toThrow();
    await closing;
    expect(nativeCalls).toBe(0);
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, {
    contextProvider: {
      ...contextProvider,
      async decorateMessage() {
        if (compactionStarted) {
          decorationStarted.resolve();
          await releaseDecoration.promise;
        }
        return [];
      },
    },
  });
});

test("native compacted and unavailable settlements cannot persist after interruption", async () => {
  for (const status of ["compacted", "unavailable"] as const) {
    const controlled = controlledInference();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const provider: InferenceScopeProvider = {
      ...controlled.provider,
      async compact(_call, request) {
        started.resolve();
        await finish.promise;
        return status === "compacted" ? { status, report: {
          owner: "harness", provider: model.provider,
          coversThroughMessageId: request.handoff.entries.at(-1)!.id, summary,
        } } : { status };
      },
    };
    await withAgent(async ({ agent, scope }) => {
      const { session } = await createSession(scope);
      const turn = await send(scope, session.id, [{ type: "text", text: "native cancellation" }]);
      (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
      await turn.done;
      const compact = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
      const outcome = compact.then(() => "completed", () => "cancelled");
      await started.promise;
      await scope.interruptSession(surface, session.id, ownerProof);
      expect(await outcome).toBe("cancelled");
      finish.resolve();
      expect(agent.store.db.query("SELECT COUNT(*) AS count FROM compactions WHERE session_id = ?").get(session.id))
        .toEqual({ count: 0 });
    }, { [model.provider]: withCapabilities(provider, { native: true }) }, { contextProvider });
  }
});

test("inference provider lifecycle cancellation stops native compaction persistence", async () => {
  const controlled = controlledInference();
  const started = Promise.withResolvers<void>();
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact() {
      started.resolve();
      return new Promise(() => {});
    },
  };
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "lifecycle cancellation" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
    await turn.done;
    const compact = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
    const outcome = compact.then(() => "completed", () => "cancelled");
    await started.promise;
    agent.handleProviderLifecycle("core:PluginMIA", {
      plugin: model.provider, scopes: ["inference@1"], severity: "minor", reason: "test lifecycle abort",
    });
    expect(await outcome).toBe("cancelled");
    expect(agent.store.db.query("SELECT COUNT(*) AS count FROM compactions WHERE session_id = ?").get(session.id))
      .toEqual({ count: 0 });
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, { contextProvider });
});

test("provider reports with negative, fractional, NaN, or infinite token counts are rejected", async () => {
  for (const tokenCount of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const controlled = controlledInference();
    await withAgent(async ({ agent, scope }) => {
      const { session } = await createSession(scope);
      const first = await send(scope, session.id, [{ type: "text", text: "prior" }]);
      (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
      await first.done;
      const current = await send(scope, session.id, [{ type: "text", text: "reported" }]);
      const call = await controlled.waitForCall(1);
      call.finish({ reason: "stop", text: "answer", compactions: [{
        owner: "harness", provider: model.provider, coversThroughMessageId: first.messageId,
        summary, tokensBefore: tokenCount,
      } as CompactionReport] });
      await current.done;
      expect(agent.store.db.query("SELECT COUNT(*) AS count FROM compactions WHERE session_id = ?").get(session.id))
        .toEqual({ count: 0 });
    }, { [model.provider]: withCapabilities(controlled.provider, { compacts: true }) });
  }
});

test("pre.edit model selection can restore native compaction eligibility", async () => {
  const controlled = controlledInference();
  let nativeCalls = 0;
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      nativeCalls += 1;
      return { status: "compacted", report: {
        owner: "harness", provider: model.provider,
        coversThroughMessageId: request.handoff.entries.at(-1)!.id, summary,
      } };
    },
  };
  const foreignModel = { provider: "foreign-summarizer", model: "foreign-model" };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "native eligibility" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
    await turn.done;
    await scope.compactSession(surface, session.id, { ...ownerProof, model: foreignModel });
    expect(nativeCalls).toBe(1);
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
    beforeEvent({ event, data }) {
      if (event === "Compact") (data as AgentCompactEvent).model = model;
    },
  });
});

test("empty plugin prefix still allows pre.edit to restore native compaction", async () => {
  const controlled = controlledInference();
  const reportedBoundaryIds: string[] = [];
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      const boundary = request.handoff.entries.at(-1)!.id;
      reportedBoundaryIds.push(boundary);
      return { status: "compacted", report: {
        owner: "harness", provider: model.provider,
        coversThroughMessageId: boundary, summary,
      } };
    },
  };
  const foreignModel = { provider: "foreign-summarizer", model: "foreign-model" };
  const events: EventEnd[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "short history" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
    await turn.done;
    const result = await scope.compactSession(surface, session.id, { ...ownerProof, model: foreignModel });
    expect(reportedBoundaryIds).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect((events[0]!.result as { coversThroughMessageId: string }).coversThroughMessageId).toBe(reportedBoundaryIds[0]);
    expect(result.coversThroughMessageId).toBe(reportedBoundaryIds[0]);
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 100_000 }; },
    },
    beforeEvent({ event, data }) {
      if (event === "Compact") (data as AgentCompactEvent).model = model;
    },
    afterEvent(end) {
      if (end.envelope.event === "Compact") events.push(end);
    },
  });
});

test("foreign compaction summarizers use their own native tool safety capabilities", async () => {
  let foreignCapabilityCalls = 0;
  let foreignRunCalls = 0;
  let turnCount = 0;
  let budgetCalls = 0;
  const sessionProvider = withCapabilities(inference(async () => {
    turnCount += 1;
    return { reason: "stop", text: "answer" };
  }));
  const foreign: InferenceScopeProvider = {
    ...inference(async () => {
      foreignRunCalls += 1;
      throw new Error("unsafe foreign summarizer must not run");
    }),
    async getCapabilities() {
      foreignCapabilityCalls += 1;
      return {
        provider: "foreign-summarizer", label: "Foreign", supportsStreaming: true,
        supportsTools: true, supportsStructuredOutput: true, supportsImages: true,
        canDisableNativeTools: false, nativeToolsDisabled: false,
        unmediatedNativeTools: [{ name: "shell", canDisable: false, enabledByDefault: true }], triggersOwnCompaction: false,
        exposesCompactionBoundary: false, supportsNativeCompaction: false,
      };
    },
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "safety check history" }]);
    await first.done;
    const next = await send(scope, session.id, [{ type: "text", text: "trigger compaction" }]);
    const outcome = await next.done;
    expect(outcome.outcome).not.toBe("completed");
    expect(foreignCapabilityCalls).toBe(1);
    expect(foreignRunCalls).toBe(0);
    expect(turnCount).toBe(1);
  }, { [model.provider]: sessionProvider, "foreign-summarizer": foreign }, {
    config: {
      compactionThreshold: 0.01,
      summarizerModel: { provider: "foreign-summarizer", model: "foreign-model" },
    },
    contextProvider: {
      ...contextProvider,
      async computeBudget() {
        budgetCalls += 1;
        return { shouldCompact: budgetCalls > 1, targetHistoryTokens: 0, reservedOutputTokens: 100 };
      },
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
  });
});

test("pre.edit restores the session provider using its cached dispatch capabilities", async () => {
  let capabilityCalls = 0;
  let budgetCalls = 0;
  const controlled = controlledInference();
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async getCapabilities() {
      capabilityCalls += 1;
      return {
        provider: model.provider, label: "Session provider", supportsStreaming: true,
        supportsTools: true, supportsStructuredOutput: true, supportsImages: true,
        canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
        triggersOwnCompaction: false, exposesCompactionBoundary: false, supportsNativeCompaction: true,
      };
    },
    async compact(_call, request) {
      return { status: "compacted", report: {
        owner: "harness", provider: model.provider,
        coversThroughMessageId: request.handoff.entries.at(-1)!.id, summary,
      } };
    },
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "cached capability history" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
    await first.done;
    const next = await send(scope, session.id, [{ type: "text", text: "restore native model" }]);
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: "answer" });
    expect(await next.done).toMatchObject({ outcome: "completed" });
    expect(capabilityCalls).toBe(2);
  }, { [model.provider]: provider }, {
    config: {
      compactionThreshold: 0.01,
      summarizerModel: { provider: "foreign-summarizer", model: "foreign-model" },
    },
    contextProvider: {
      ...contextProvider,
      async computeBudget() {
        budgetCalls += 1;
        return { shouldCompact: budgetCalls > 1, targetHistoryTokens: 0, reservedOutputTokens: 100 };
      },
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
    beforeEvent({ event, data }) {
      if (event === "Compact") (data as AgentCompactEvent).model = model;
    },
  });
});

test("native compaction preserves a reported earlier marker bookmark and its tail", async () => {
  const controlled = controlledInference();
  const bookmarks: Array<{ boundary: string; ids: string[] }> = [];
  const events: EventEnd[] = [];
  const provider: InferenceScopeProvider = {
    ...controlled.provider,
    async compact(_call, request) {
      const firstMarker = bookmarks[0]?.boundary;
      const boundary = firstMarker && request.handoff.entries.some(({ id }) => id === firstMarker)
        ? firstMarker : request.handoff.entries[0]!.id;
      bookmarks.push({ boundary, ids: request.handoff.entries.map(({ id }) => id) });
      return { status: "compacted", report: { owner: "harness", provider: model.provider, coversThroughMessageId: boundary, summary } };
    },
  };
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "bookmarked input" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "preserved answer" });
    await first.done;
    const answer = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!;
    const initial = await scope.compactSession(surface, session.id, ownerProof);
    const next = await scope.compactSession(surface, session.id, ownerProof);
    expect(bookmarks[1]!.boundary).toBe(initial.compactionId);
    expect(next.coversThroughMessageId).toBe(initial.compactionId);
    expect((events.at(-1)!.result as { coversThroughMessageId: string }).coversThroughMessageId).toBe(initial.compactionId);
    const saved = agent.store.db.query("SELECT covers_through_message_id FROM compactions WHERE id = ?")
      .get(next.compactionId) as { covers_through_message_id: string };
    expect(saved.covers_through_message_id).toBe(initial.compactionId);
    const turn = await send(scope, session.id, [{ type: "text", text: "after bookmark" }]);
    const run = await controlled.waitForCall(1);
    expect(run.request.handoff!.entries.map(({ id }) => id)).toContain(answer.id);
    expect(run.request.handoff!.entries.map(({ id }) => id)).toContain(turn.messageId);
    run.finish({ reason: "stop", text: "answer" });
    await turn.done;
  }, { [model.provider]: withCapabilities(provider, { native: true }) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
    afterEvent(end) {
      if (end.envelope.event === "Compact") events.push(end);
    },
  });
});

test("turn dispatch capabilities are reused during proactive compaction", async () => {
  let capabilityCalls = 0;
  let turnCount = 0;
  const base = inference(async () => {
    turnCount += 1;
    return { reason: "stop", text: turnCount === 1 ? summary : "answer" };
  });
  const provider: InferenceScopeProvider = {
    ...base,
    async getCapabilities() {
      capabilityCalls += 1;
      if (capabilityCalls > 2) throw new Error("capabilities lookup became unavailable");
      return {
        provider: model.provider, label: "test", supportsStreaming: true, supportsTools: true,
        supportsStructuredOutput: true, supportsImages: true, canDisableNativeTools: true,
        nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false,
        exposesCompactionBoundary: false, supportsNativeCompaction: false,
      };
    },
    async listModels() { return [{ provider: model.provider, id: model.model, label: "test", supportsTools: true, contextWindow: 100 }]; },
  };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "old context" }]);
    await first.done;
    const second = await send(scope, session.id, [{ type: "text", text: "auto compact" }]);
    expect(await second.done).toMatchObject({ outcome: "completed" });
    expect(capabilityCalls).toBe(2);
    expect(turnCount).toBe(3);
    expect((await scope.getSessionMessages(surface, session.id, ownerProof)).map(({ kind }) => kind)).toContain("compaction");
  }, { [model.provider]: provider }, {
    config: { compactionThreshold: 0.01 },
    contextProvider: {
      ...contextProvider,
      async computeBudget() { return { shouldCompact: true, targetHistoryTokens: 0, reservedOutputTokens: 100 }; },
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
  });
});

test("public message reads normalize legacy compaction owners", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "legacy marker" }]);
    (await controlled.waitForCall(0)).finish({ reason: "stop", text: "answer" });
    await turn.done;
    const compact = Promise.resolve(scope.compactSession(surface, session.id, ownerProof));
    (await controlled.waitForCall(1)).finish({ reason: "stop", text: summary });
    const result = await compact;
    const row = agent.store.getMessageRow(result.compactionId, session.id)!;
    const parts = JSON.parse(row.parts_json) as Array<Record<string, unknown>>;
    delete parts[0]!.owner;
    agent.store.db.query("UPDATE messages SET parts_json = ? WHERE id = ? AND session_id = ?")
      .run(JSON.stringify(parts), result.compactionId, session.id);
    expect(await scope.getSessionMessages(surface, session.id, ownerProof)).toContainEqual(expect.objectContaining({
      id: result.compactionId,
      parts: [expect.objectContaining({ type: "compaction", owner: "plugin" })],
    }));
  }, { [model.provider]: withCapabilities(controlled.provider) }, { contextProvider });
});
