import { expect, test } from "bun:test";
import type {
  AgentCompactEvent,
  CompactionPromptInput,
  CompactionReport,
  ComputeBudgetInput,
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
  modelRef?: ModelRef; contextWindow?: number; compacts?: boolean; exposesBoundary?: boolean;
} = {}): InferenceScopeProvider {
  const { modelRef = model, contextWindow = 1000, compacts = false, exposesBoundary = compacts } = options;
  return {
    ...provider,
    async getCapabilities() {
      return {
        provider: modelRef.provider, label: "Test inference", supportsStreaming: true,
        supportsTools: true, supportsStructuredOutput: true, supportsImages: true,
        canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
        triggersOwnCompaction: compacts, exposesCompactionBoundary: exposesBoundary,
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
    }, { [model.provider]: withCapabilities(controlled.provider) }, {
      contextProvider,
      afterEvent(end) {
        if (end.envelope.event === "Compact") events.push(end);
      },
    });
  });
}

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
    expect(resumed.request.handoff?.input.fromEntryId).toBe(queued.messageId);
    resumed.finish({ reason: "stop", text: "answer" });
    expect((await queued.done).outcome).toBe("completed");
  }, { [model.provider]: withCapabilities(controlled.provider) }, {
    contextProvider: {
      ...contextProvider,
      async getCompactionPrompt() { return { systemPrompt: prompt, preserveRecentTokens: 0 }; },
    },
  });
});

test("a Compact pre-check can reject manual compaction before inference or persistence", async () => {
  const providerCalls: string[] = [];
  const provider = withCapabilities(inference(async (_call, request) => {
    providerCalls.push(request.handoff ? "turn" : "summary");
    return { reason: "stop", text: "answer" };
  }));
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const initial = await send(scope, session.id, [{ type: "text", text: "old input" }]);
    await initial.done;
    await expect(scope.compactSession(surface, session.id, ownerProof)).rejects.toThrow();
    expect(providerCalls).toEqual(["turn"]);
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
    expect(call.request.handoff?.input.fromEntryId).toBe(current.messageId);
    const report: CompactionReport = {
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
