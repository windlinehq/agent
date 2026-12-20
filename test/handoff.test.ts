import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ContextScopeProvider, InferenceRunRequest, MessageDecoratorMetadata, ModelRef, ToolResult } from "@windline/sdk";
import { controlledInference, createSession, inference, model, otherProof, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

function handoffOf(request: InferenceRunRequest) {
  if (!request.handoff) throw new Error("Expected a session handoff.");
  expect(request.messages).toBeUndefined();
  return request.handoff;
}

test("keeps the running model and switches a queued turn when it starts", async () => {
  const original = controlledInference();
  const alternate = controlledInference();
  const switched: ModelRef = { provider: "second-inference", model: model.model, effort: "high", fast: true };
  await withAgent(async ({ scope, reopen }) => {
    const { session, project } = await createSession(scope);
    await scope.updateProject(surface, project.id, { defaultModel: model }, ownerProof);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    const firstCall = await original.waitForCall(0);
    const firstHandoff = handoffOf(firstCall.request);
    expect(firstHandoff).toMatchObject({
      version: 1, sessionId: session.id, runId: first.runId, target: model, input: { fromEntryId: first.messageId },
    });
    expect(firstHandoff.previous).toBeUndefined();

    const second = await send(scope, session.id, [{ type: "text", text: "second input" }]);
    expect(second.queued).toBe(true);
    expect(await scope.setSessionModel(surface, session.id, switched, ownerProof)).toMatchObject({ model: switched });
    expect(await scope.getRun(surface, first.runId, ownerProof)).toMatchObject({ status: "running" });
    expect(firstCall.options.signal?.aborted).toBe(false);
    expect(alternate.calls).toHaveLength(0);
    firstCall.finish({ reason: "stop", text: "first answer" });
    expect((await first.done).outcome).toBe("completed");

    const secondCall = await alternate.waitForCall(0);
    const secondHandoff = handoffOf(secondCall.request);
    expect(secondCall.request).toMatchObject({ model: switched.model, effort: "high", fast: true });
    expect(secondHandoff).toMatchObject({
      target: switched,
      input: { fromEntryId: second.messageId },
      previous: {
        provider: model.provider, model: model.model, runId: first.runId, providerChanged: true, modelChanged: true,
      },
    });
    const originalAnswer = secondHandoff.entries.find((entry) => entry.id === secondHandoff.previous?.lastEntryId);
    expect(originalAnswer).toMatchObject({
      role: "assistant", parts: [{ type: "text", text: "first answer" }],
      origin: { provider: model.provider, model: model.model, runId: first.runId },
    });
    expect(secondHandoff.entries[0]).toEqual(firstHandoff.entries[0]);
    secondCall.finish({ reason: "stop", text: "second answer" });
    await second.done;

    const restarted = await reopen();
    expect(await restarted.getSessionState(surface, session.id, ownerProof)).toMatchObject({ effectiveModel: switched });
    expect((await restarted.setSessionModel(surface, session.id, null, ownerProof)).model).toBeUndefined();
    const third = await send(restarted, session.id, [{ type: "text", text: "third input" }]);
    const thirdCall = await original.waitForCall(1);
    const thirdHandoff = handoffOf(thirdCall.request);
    expect(thirdHandoff.entries.slice(0, 3)).toEqual(secondHandoff.entries);
    expect(thirdHandoff).toMatchObject({ target: model, previous: { provider: switched.provider, runId: second.runId } });
    const secondAnswer = thirdHandoff.entries.find((entry) => entry.id === thirdHandoff.previous?.lastEntryId);
    expect(secondAnswer?.parts).toEqual([{ type: "text", text: "second answer" }]);
    thirdCall.finish({ reason: "stop", text: "third answer" });
    await third.done;
  }, { [model.provider]: original.provider, [switched.provider]: alternate.provider });
});

test("keeps later queued messages out of the current handoff and puts the prior answer before the current input", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    const firstCall = await controlled.waitForCall(0);
    const second = await send(scope, session.id, [{ type: "text", text: "second input" }]);
    const third = await send(scope, session.id, [{ type: "text", text: "third input" }]);
    expect(second.queued && third.queued).toBe(true);
    firstCall.finish({ reason: "stop", text: "first answer" });
    await first.done;

    const secondCall = await controlled.waitForCall(1);
    const handoff = handoffOf(secondCall.request);
    expect(handoff.input?.fromEntryId).toBe(second.messageId);
    if (!handoff.previous) throw new Error("Expected the preceding inference turn.");
    expect(handoff.entries.map((entry) => entry.id)).toEqual([
      first.messageId, handoff.previous.lastEntryId, second.messageId,
    ]);
    expect(handoff.entries.map(({ seq }) => seq)).toEqual(handoff.entries.map(({ seq }) => seq).sort((a, b) => a - b));
    secondCall.finish({ reason: "stop", text: "second answer" });
    await second.done;
    const thirdCall = await controlled.waitForCall(2);
    expect(handoffOf(thirdCall.request).entries.at(-1)?.id).toBe(third.messageId);
    thirdCall.finish({ reason: "stop", text: "third answer" });
    await third.done;
  }, { [model.provider]: controlled.provider });
});

test("keeps saved user input completed when its queued run is cancelled", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    const firstCall = await controlled.waitForCall(0);
    const cancelled = await send(scope, session.id, [{ type: "text", text: "saved input" }]);
    expect(await scope.cancelRun(surface, session.id, cancelled.runId, ownerProof)).toMatchObject({ wasQueued: true });
    expect((await cancelled.done).outcome).toBe("cancelled");
    firstCall.finish({ reason: "stop", text: "first answer" });
    await first.done;

    const next = await send(scope, session.id, [{ type: "text", text: "next input" }]);
    const nextCall = await controlled.waitForCall(1);
    const handoff = handoffOf(nextCall.request);
    expect(handoff.entries.find(({ id }) => id === cancelled.messageId)).toMatchObject({
      role: "user", status: "completed", parts: [{ type: "text", text: "saved input" }],
    });
    nextCall.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: controlled.provider });
});

test("hands off interrupted partial output when the next turn selects another model", async () => {
  const controlled = controlledInference();
  const nextModel: ModelRef = { ...model, model: "new-model" };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    const firstCall = await controlled.waitForCall(0);
    firstCall.options.onEvent?.({ type: "text_delta", text: "partial answer" });
    await scope.setSessionModel(surface, session.id, nextModel, ownerProof);
    const second = await send(scope, session.id, [{ type: "text", text: "new input" }], { delivery: "interrupt" });
    expect((await first.done).outcome).toBe("cancelled");
    const secondCall = await controlled.waitForCall(1);
    const handoff = handoffOf(secondCall.request);
    expect(handoff).toMatchObject({
      target: nextModel,
      previous: { runId: first.runId, model: model.model, providerChanged: false, modelChanged: true },
    });
    expect(handoff.entries.find(({ id }) => id === handoff.previous?.lastEntryId)).toMatchObject({
      role: "assistant", status: "interrupted",
      parts: [{ type: "text", text: "partial answer" }],
      origin: { provider: model.provider, model: model.model, runId: first.runId },
    });
    secondCall.finish({ reason: "stop", text: "answer" });
    await second.done;
  }, { [model.provider]: controlled.provider });
});

test("uses the rewound transcript after an unavailable provider and a switch back", async () => {
  const controlled = controlledInference();
  const unavailable: ModelRef = { provider: "missing-inference", model: "missing-model" };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    const firstCall = await controlled.waitForCall(0);
    firstCall.finish({ reason: "stop", text: "first answer" });
    await first.done;
    const firstAnswer = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!;
    await scope.setSessionModel(surface, session.id, unavailable, ownerProof);
    const failed = await send(scope, session.id, [{ type: "text", text: "failed input" }]);
    expect(await failed.done).toMatchObject({ outcome: "failed", errorCode: "provider_unavailable" });
    expect((await scope.getSession(surface, session.id, ownerProof))?.model).toEqual(unavailable);
    expect(await scope.rewindSession(surface, session.id, firstAnswer.id, ownerProof)).toMatchObject({
      revertedMessageIds: [failed.messageId],
    });
    await scope.setSessionModel(surface, session.id, model, ownerProof);
    const next = await send(scope, session.id, [{ type: "text", text: "next input" }]);
    const nextCall = await controlled.waitForCall(1);
    const handoff = handoffOf(nextCall.request);
    expect(handoff.entries.map(({ id }) => id)).toEqual([first.messageId, firstAnswer.id, next.messageId]);
    expect(handoff.previous).toMatchObject({
      runId: first.runId, lastEntryId: firstAnswer.id, providerChanged: false, modelChanged: false,
    });
    nextCall.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: controlled.provider });
});

test("starts the handoff at a stored compaction summary", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "covered input" }]);
    const firstCall = await controlled.waitForCall(0);
    firstCall.finish({ reason: "stop", text: "covered answer" });
    await first.done;
    const covered = (await scope.getSessionMessages(surface, session.id, ownerProof)).at(-1)!;
    const compactionId = "stored-summary";
    agent.store.insertMessage({
      id: compactionId, sessionId: session.id, role: "assistant", kind: "compaction",
      caller: "plugin:windline-agent", ownerUserId: session.ownerUserId,
      parts: [{ type: "compaction", compactionId, owner: "plugin", ownerPluginId: "windline-agent", coversThroughMessageId: covered.id, summary: "Earlier summary" }],
    });

    const next = await send(scope, session.id, [{ type: "text", text: "next input" }]);
    const nextCall = await controlled.waitForCall(1);
    expect(handoffOf(nextCall.request).entries).toMatchObject([
      { id: compactionId, kind: "compaction", parts: [{ type: "compaction", coversThroughMessageId: covered.id, summary: "Earlier summary" }] },
      { id: next.messageId, role: "user" },
    ]);
    nextCall.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: controlled.provider });
});

test("assembles handoffs by compaction owner and provider, including opaque multi-compaction chains", async () => {
  const received: Record<string, unknown[]> = { a: [], b: [] };
  const providerA = inference(async (_call, request) => {
    if (request.handoff) received.a.push(request.handoff);
    return { reason: "stop", text: "answer" };
  });
  const providerB = inference(async (_call, request) => {
    if (request.handoff) received.b.push(request.handoff);
    return { reason: "stop", text: "answer" };
  });
  const targetB = { provider: "alternate-inference", model: "alternate-model" };
  await withAgent(async ({ agent, scope }) => {
    const cases = [
      { name: "same opaque harness", owner: "harness" as const, provider: model.provider, summary: null, target: model, chain: false },
      { name: "readable foreign harness", owner: "harness" as const, provider: model.provider, summary: "Foreign summary", target: targetB, chain: false },
      { name: "plugin compaction", owner: "plugin" as const, provider: undefined, summary: "Plugin summary", target: targetB, chain: false },
      { name: "opaque harness on readable chain", owner: "harness" as const, provider: model.provider, summary: null, target: targetB, chain: true },
    ];
    for (const [index, scenario] of cases.entries()) {
      const { session } = await createSession(scope);
      const first = await send(scope, session.id, [{ type: "text", text: `source ${scenario.name}` }]);
      await first.done;
      const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
      const firstAnswer = messages.at(-1)!;
      if (scenario.chain) {
        const readableId = `readable-${index}`;
        agent.store.insertMessage({
          id: readableId, sessionId: session.id, role: "assistant", kind: "compaction", caller: "plugin:windline-agent",
          ownerUserId: session.ownerUserId,
          parts: [{ type: "compaction", compactionId: readableId, owner: "plugin", ownerPluginId: "windline-agent",
            coversThroughMessageId: first.messageId, summary: "Earlier readable summary" }],
        });
      }
      const compactionId = `marker-${index}`;
      agent.store.insertMessage({
        id: compactionId, sessionId: session.id, role: "assistant", kind: "compaction", caller: "plugin:windline-agent",
        ownerUserId: session.ownerUserId,
        parts: [{ type: "compaction", compactionId, owner: scenario.owner, ...(scenario.provider ? { provider: scenario.provider } : {}),
          coversThroughMessageId: scenario.chain ? firstAnswer.id : first.messageId,
          summary: scenario.summary }],
      });
      if (scenario.target.provider !== model.provider) await scope.setSessionModel(surface, session.id, scenario.target, ownerProof);
      const next = await send(scope, session.id, [{ type: "text", text: `next ${scenario.name}` }]);
      await next.done;
      const handoff = (scenario.target.provider === model.provider ? received.a : received.b).at(-1) as {
        entries: { id: string; kind: string; parts: unknown[] }[];
      };
      const leading = handoff.entries[0];
      if (scenario.chain) {
        expect(leading).toMatchObject({ id: `readable-${index}`, kind: "compaction", parts: [{ summary: "Earlier readable summary" }] });
        expect(handoff.entries.some(({ id }) => id === compactionId)).toBe(false);
      } else {
        expect(leading).toMatchObject({ id: compactionId, kind: "compaction", parts: [{ summary: scenario.summary }] });
      }
      expect(handoff.entries.at(-1)?.id).toBe(next.messageId);
    }
  }, { [model.provider]: providerA, [targetB.provider]: providerB });
});

test("forks omit opaque harness markers while retaining the canonical transcript", async () => {
  let received: { id: string; kind: string; parts: unknown[] }[] = [];
  const provider = inference(async (_call, request) => {
    if (request.handoff) received = request.handoff.entries.map(({ id, kind, parts }) => ({ id, kind, parts }));
    return { reason: "stop", text: "answer" };
  });
  await withAgent(async ({ agent, scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "canonical input" }]);
    await first.done;
    const markerId = "opaque-harness-marker";
    agent.store.insertMessage({
      id: markerId,
      sessionId: session.id,
      role: "assistant",
      kind: "compaction",
      caller: "plugin:windline-agent",
      ownerUserId: session.ownerUserId,
      parts: [{ type: "compaction", compactionId: markerId, owner: "harness", provider: model.provider,
        summary: null, coversThroughMessageId: first.messageId }],
    });
    const fork = await scope.forkSession(surface, session.id, ownerProof);
    expect((await scope.getSessionMessages(surface, fork.id, ownerProof)).some(({ id }) => id === markerId)).toBe(false);
    const next = await send(scope, fork.id, [{ type: "text", text: "fork input" }]);
    await next.done;
    expect(received.map(({ parts }) => parts)).toMatchObject([
      [{ type: "text", text: "canonical input" }],
      [{ type: "text", text: "answer" }],
      [{ type: "text", text: "fork input" }],
    ]);
    expect(received.some(({ id }) => id === markerId)).toBe(false);
    expect(received).toHaveLength(3);
  }, { [model.provider]: provider });
});

test("forks a fresh session with the original inference provenance intact", async () => {
  const controlled = controlledInference();
  const nextModel: ModelRef = { ...model, model: "fork-model" };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "first input" }]);
    const firstCall = await controlled.waitForCall(0);
    firstCall.finish({ reason: "stop", text: "first answer" });
    await first.done;

    const fork = await scope.forkSession(surface, session.id, ownerProof);
    await scope.setSessionModel(surface, fork.id, nextModel, ownerProof);
    const next = await send(scope, fork.id, [{ type: "text", text: "fork input" }]);
    const nextCall = await controlled.waitForCall(1);
    const handoff = handoffOf(nextCall.request);
    expect(handoff.sessionId).toBe(fork.id);
    expect(handoff.sessionId).not.toBe(session.id);
    expect(handoff.previous).toBeUndefined();
    expect(handoff.entries.map(({ parts }) => parts[0])).toEqual([
      { type: "text", text: "first input" }, { type: "text", text: "first answer" }, { type: "text", text: "fork input" },
    ]);
    expect(handoff.entries[1]?.origin).toMatchObject({ provider: model.provider, model: model.model, runId: first.runId });
    nextCall.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: controlled.provider });
});

test("serves historical attachments in the handoff and refuses ids outside it", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const { session: separate } = await createSession(scope, { selectedModel: null, proof: otherProof });
    await scope.sendMessage(surface, {
      sessionId: separate.id, ...otherProof,
      parts: [{ type: "file", name: "separate.txt", data: "c2VwYXJhdGU=", mimeType: "text/plain" }],
    });
    const [otherMessage] = await scope.getSessionMessages(surface, separate.id, otherProof);
    const [separateFile] = otherMessage.parts;
    if (separateFile.type !== "file") throw new Error("Expected a stored attachment.");

    const first = await send(scope, session.id, [{ type: "file", name: "note.txt", data: "aGVsbG8=", mimeType: "text/plain" }]);
    const firstCall = await controlled.waitForCall(0);
    firstCall.finish({ reason: "stop", text: "first answer" });
    await first.done;
    const next = await send(scope, session.id, [{ type: "text", text: "read the file again" }]);
    const nextCall = await controlled.waitForCall(1);
    const part = handoffOf(nextCall.request).entries[0]?.parts[0];
    expect(part).toMatchObject({ type: "attachment_ref", kind: "file", mimeType: "text/plain", name: "note.txt", sizeBytes: 5 });
    const { signal, attachments } = nextCall.options;
    if (part?.type !== "attachment_ref" || !signal || !attachments) throw new Error("Expected a resolvable reference.");
    expect(await attachments.read(part.attachmentId, signal)).toEqual({ data: "aGVsbG8=", mimeType: "text/plain" });
    await expect(attachments.read(separateFile.blobId, signal)).rejects.toThrow();
    nextCall.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: controlled.provider });
});

test("uses a minimal system prompt when no context provider is installed", async () => {
  let request: InferenceRunRequest | undefined;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "input" }]);
    expect((await turn.done).outcome).toBe("completed");
    if (!request) throw new Error("Expected an inference request.");
    expect(request.systemPrompt?.trim()).toBeTruthy();
    expect(handoffOf(request).estimates).toBeUndefined();
  }, { [model.provider]: inference(async (_call, req) => { request = req; return { reason: "stop", text: "answer" }; }) });
});

const systemPrompt = "Keep answers brief.";
const contextProvider = {
  async buildSystemPrompt() {
    return { rendered: systemPrompt, estimatedTokens: 5, sections: [], loadedFiles: [] };
  },
  async listTransformRules() { return { version: 1, rules: [] }; },
  async decorateMessage() { return []; },
  async estimateTokens(_call, text) { return text === systemPrompt ? 5 : 12; },
  async computeBudget() { return { shouldCompact: false, reservedOutputTokens: 100, targetHistoryTokens: 1000 }; },
} satisfies Pick<ContextScopeProvider, "buildSystemPrompt" | "listTransformRules" | "decorateMessage" | "estimateTokens" | "computeBudget">;

test("reprojects stored text with current transforms and hashes the projected handoff", async () => {
  const controlled = controlledInference();
  const metadata: MessageDecoratorMetadata[] = [];
  let version = 1;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "replace me" }], { untrusted: true });
    const firstCall = await controlled.waitForCall(0);
    const firstHandoff = handoffOf(firstCall.request);
    const firstEntry = firstHandoff.entries[0];
    expect(firstCall.request.systemPrompt).toBe(systemPrompt);
    expect(firstHandoff.systemPromptHash).toBe(createHash("sha256").update(systemPrompt).digest("hex"));
    expect(firstHandoff.estimates).toEqual({ systemPromptTokens: 5, toolSchemaTokens: 12, inputTokens: 12 });
    expect(firstEntry).toMatchObject({
      id: first.messageId, status: "completed", untrusted: true,
      parts: [{ type: "text", text: "role: user" }, { type: "text", text: "clean-1" }],
    });
    const canonical = '{"kind":"message","parts":[{"text":"role: user","type":"text"},{"text":"clean-1","type":"text"}],"role":"user","status":"completed","untrusted":true}';
    expect(firstEntry.hash).toBe(createHash("sha256").update(canonical).digest("hex"));
    firstCall.finish({ reason: "stop", text: "replace me" });
    await first.done;

    version = 2;
    const next = await send(scope, session.id, [{ type: "text", text: "next input" }]);
    const nextCall = await controlled.waitForCall(1);
    const [replayed, answer] = handoffOf(nextCall.request).entries;
    expect(replayed.id).toBe(firstEntry.id);
    expect(replayed.hash).not.toBe(firstEntry.hash);
    expect(replayed.parts).toEqual([{ type: "text", text: "role: user" }, { type: "text", text: "clean-2" }]);
    expect(answer.parts).toEqual([{ type: "text", text: "role: assistant" }, { type: "text", text: "replace me" }]);
    expect(metadata[0]).toEqual({
      caller: surface.caller, ownerUserId: session.ownerUserId, timestamp: expect.any(String), role: "user", untrusted: true,
    });
    const [stored] = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(stored.parts).toEqual([{ type: "text", text: "replace me" }]);
    nextCall.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: controlled.provider }, {
    contextProvider: {
      ...contextProvider,
      async decorateMessage(_call, meta) { metadata.push(meta); return [`role: ${meta.role}`]; },
      async listTransformRules() {
        return { version, rules: [{ id: "clean-input", targets: ["user"], pattern: "replace me", replace: `clean-${version}` }] };
      },
    },
  });
});

test("passes the caller's header metadata to the context decorator", async () => {
  const metadata: MessageDecoratorMetadata[] = [];
  const headers = { channel: "test", sender: "test-user" };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const finished = Promise.withResolvers<void>();
    await scope.sendMessage(surface, {
      sessionId: session.id, ...ownerProof, headers, parts: [{ type: "text", text: "input" }],
    }, { onDelta(delta) { if (delta.type === "finish") finished.resolve(); } });
    await finished.promise;
    expect(metadata[0]).toMatchObject({ channel: headers.channel, meta: headers, caller: surface.caller });
  }, { [model.provider]: inference(async () => ({ reason: "stop", text: "answer" })) }, {
    contextProvider: {
      ...contextProvider,
      async decorateMessage(_call, meta) { metadata.push(meta); return []; },
    },
  });
});

test("routes qualified bridge tools and applies output transforms before returning results to inference", async () => {
  const controlled = controlledInference();
  const invoked: string[] = [];
  const raw: ToolResult = { content: [{ type: "text", text: "raw-result" }] };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "look up an entry" }]);
    const firstCall = await controlled.waitForCall(0);
    const { tools, signal } = firstCall.options;
    if (!tools || !signal) throw new Error("Expected the turn tool bridge.");
    const specs = handoffOf(firstCall.request).tools;
    expect(specs.map(({ name }) => name)).toEqual(["first_lookup", "second_lookup"]);
    expect(tools.list()).toEqual(specs);
    const result = await tools.call("lookup-call", "second_lookup", { query: "entry" }, signal);
    expect(invoked).toEqual(["second"]);
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(messages.at(-1)).toMatchObject({ role: "tool", parts: [{ type: "tool_result", content: raw.content }] });

    firstCall.finish({ reason: "stop", text: "answer" });
    await first.done;
    const next = await send(scope, session.id, [{ type: "text", text: "next input" }]);
    const nextCall = await controlled.waitForCall(1);
    const toolEntry = handoffOf(nextCall.request).entries.find(({ role }) => role === "tool");
    const transformed: ToolResult["content"] = [{ type: "text", text: "filtered-result" }];
    expect(toolEntry).toMatchObject({
      parts: [{ type: "tool_result", callId: "lookup-call", content: transformed }],
      origin: { provider: model.provider, model: model.model, runId: first.runId },
    });
    expect(result.content).toEqual(transformed);
    nextCall.finish({ reason: "stop", text: "answer" });
    await next.done;
  }, { [model.provider]: controlled.provider }, {
    approveTools: true,
    tools: {
      first: toolProvider("first", async () => { invoked.push("first"); return raw; }),
      second: toolProvider("second", async () => { invoked.push("second"); return raw; }),
    },
    contextProvider: {
      ...contextProvider,
      async listTransformRules() {
        return { version: 1, rules: [{ id: "clean-result", targets: ["toolResult"], pattern: "raw-result", replace: "filtered-result" }] };
      },
    },
  });
});

test("a fork reports its own previous turn after a model switch", async () => {
  const requests: InferenceRunRequest[] = [];
  const provider = inference(async (_call, request) => {
    requests.push(request);
    return { reason: "stop", text: "answer" };
  });
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const source = await send(scope, session.id, [{ type: "text", text: "source input" }]);
    await source.done;
    const fork = await scope.forkSession(surface, session.id, ownerProof);
    const first = await send(scope, fork.id, [{ type: "text", text: "first input" }]);
    expect(await first.done).toMatchObject({ outcome: "completed" });
    await scope.setSessionModel(surface, fork.id, { ...model, model: "next-model" }, ownerProof);
    const next = await send(scope, fork.id, [{ type: "text", text: "next input" }]);
    await next.done;
    expect(handoffOf(requests[2]!).previous).toMatchObject({
      runId: first.runId, model: model.model, modelChanged: true, providerChanged: false,
    });
  }, { [model.provider]: provider });
});
