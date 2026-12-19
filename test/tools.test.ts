import { expect, test } from "bun:test";
import type { AgentInteractionEvent, EventEnd, ToolInvocationRequest, ToolResult } from "@windline/sdk";
import { writeToolAttachments } from "../src/store";
import { controlledInference, createSession, model, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

const toolOutput: ToolResult = { content: [{ type: "text", text: "private tool output" }] };

test("exposed provider tools require a fresh decision for each call before dispatch", async () => {
  const controlled = controlledInference();
  const prompts = [Promise.withResolvers<AgentInteractionEvent>(), Promise.withResolvers<AgentInteractionEvent>()];
  const invoked: ToolInvocationRequest[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "look up" }]);
    const call = await controlled.waitForCall(0);
    const input = { query: "first", apiKey: "private-key" };
    const results = prompts.map((_, index) =>
      call.options.tools!.call(String(index), "lookup", input, call.options.signal!));
    input.query = "changed after submission";
    const [first, second] = await Promise.all(prompts.map(({ promise }) => promise));
    expect(invoked).toHaveLength(0);
    expect(first.prompt).toContain("catalog/lookup");
    expect(first.prompt).toContain("first");
    expect(JSON.stringify(first)).not.toContain("private-key");
    for (const event of [second, first]) {
      expect(await scope.respondToInteraction(surface, event.interactionId, {
        sessionId: session.id, runId: turn.runId, operationRef: event.operationRef,
        approved: event === second, ...ownerProof,
      })).toEqual({ accepted: true });
    }
    expect(await results[0]).toMatchObject({ isError: true, errorCode: "TOOL_PERMISSION_DENIED" });
    expect(await results[1]).toMatchObject(toolOutput);
    expect(invoked).toMatchObject([{ callId: "1", input: { query: "first", apiKey: "private-key" } }]);
    call.finish({ reason: "stop", text: "done" });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    tools: { catalog: toolProvider("catalog", async (_call, request) => { invoked.push(request); return toolOutput; }) },
    afterEvent({ envelope }) {
      if (envelope.event !== "AgentInteraction") return;
      const event = envelope.data as AgentInteractionEvent;
      prompts[Number(event.operationRef!.id)].resolve(event);
    },
  });
});

test("queues a tool behind inference, persists intent before invocation, and redacts tool events", async () => {
  const controlled = controlledInference();
  const finished = Promise.withResolvers<EventEnd>();
  const events: EventEnd[] = [];
  const input = { query: "private tool input" };
  const tools = { catalog: toolProvider("catalog", async () => toolOutput) };
  const invoked = Promise.withResolvers<{
    caller: string;
    request: ToolInvocationRequest;
    parts: unknown[];
  }>();

  await withAgent(async ({ scope }) => {
    const { session, project } = await createSession(scope);
    const provider = tools.catalog;
    provider.invokeTool = async (call, request) => {
      const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
      invoked.resolve({ caller: call.caller, request, parts: messages.flatMap(({ parts }) => parts) });
      return toolOutput;
    };
    const turn = await send(scope, session.id, [{ type: "text", text: "turn before tools" }]);
    const first = await controlled.waitForCall(0);
    const tool = await scope.runToolInSession(surface, {
      sessionId: session.id,
      toolName: "lookup",
      input,
      untrusted: true,
      ...ownerProof,
    });
    expect(tool.queued).toBe(true);
    expect(await scope.getRun(surface, tool.runId, ownerProof)).toMatchObject({ status: "queued", callId: tool.callId });
    expect(events).toEqual([]);
    first.finish({ reason: "stop", text: "answer" });
    expect((await turn.done).outcome).toBe("completed");

    const call = await invoked.promise;
    expect(call.caller).toBe("plugin:windline-agent");
    expect(call.request).toMatchObject({
      sessionId: session.id,
      projectId: project.id,
      workspaceDir: project.workspaceDir,
      runId: tool.runId,
      callId: tool.callId,
      name: "lookup",
      input,
      ownerUserId: session.ownerUserId,
      untrusted: true,
      timeoutMs: 1000,
    });
    expect(call.request.signal).toBeInstanceOf(AbortSignal);
    expect(call.request).not.toHaveProperty("delegation");
    expect(call.parts.at(-1)).toMatchObject({ type: "tool_call", callId: tool.callId, input, provider: "catalog" });

    const ended = await finished.promise;
    expect(ended.envelope.data).toMatchObject({ runId: tool.runId, outcome: "completed" });
    expect(events.find(({ envelope }) => envelope.event === "ToolRun")?.result)
      .toMatchObject({ callId: tool.callId, toolProvider: "catalog", toolName: "lookup", isError: false });
    expect(JSON.stringify(events)).not.toContain("private tool");
    expect(await scope.getRun(surface, tool.runId, ownerProof)).toMatchObject({ toolResult: toolOutput });
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(messages.at(-1)).toMatchObject({
      role: "tool",
      runId: tool.runId,
      parts: [{ type: "tool_result", callId: tool.callId, content: toolOutput.content }],
    });
    expect(controlled.calls).toHaveLength(1);
  }, { [model.provider]: controlled.provider }, {
    approveTools: true,
    tools,
    beforeEvent({ event, data }, options) {
      if (event === "ToolRun") {
        expect(options?.editableFields).toEqual(["/timeoutMs", "/metadata"]);
        Object.assign(data as object, { timeoutMs: 1000 });
      }
    },
    afterEvent(end) {
      if (end.envelope.event === "ToolRun" || end.envelope.event === "RunEnded") events.push(end);
      if (end.envelope.event === "RunEnded" && (end.envelope.data as { kind: string }).kind === "tool") finished.resolve(end);
    },
  });
});

test("fails missing and ambiguous tools, then routes a qualified name to its provider", async () => {
  const ended: Array<ReturnType<typeof Promise.withResolvers<EventEnd>>> = [
    Promise.withResolvers<EventEnd>(), Promise.withResolvers<EventEnd>(), Promise.withResolvers<EventEnd>(),
  ];
  const invoked: string[] = [];
  let endIndex = 0;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    for (const [index, toolName] of ["missing", "lookup", "second_lookup"].entries()) {
      const tool = await scope.runToolInSession(surface, { sessionId: session.id, toolName, input: {}, ...ownerProof });
      const event = await ended[index].promise;
      const run = await scope.getRun(surface, tool.runId, ownerProof);
      expect(event.envelope.data).toMatchObject({ runId: tool.runId, outcome: index < 2 ? "failed" : "completed" });
      if (index === 0) expect(run?.errorCode).toBe("TOOL_NOT_FOUND");
    }
    expect(invoked).toEqual(["second"]);
  }, {}, {
    approveTools: true,
    tools: {
      first: toolProvider("first", async () => { invoked.push("first"); return toolOutput; }),
      second: toolProvider("second", async () => { invoked.push("second"); return toolOutput; }),
    },
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") ended[endIndex++].resolve(end);
    },
  });
});

test("records a denied tool result without invoking the provider", async () => {
  const finished = Promise.withResolvers<EventEnd>();
  let invoked = false;
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const tool = await scope.runToolInSession(surface, { sessionId: session.id, toolName: "lookup", input: {}, ...ownerProof });
    await finished.promise;
    expect(invoked).toBe(false);
    expect((await scope.getRun(surface, tool.runId, ownerProof))?.toolResult)
      .toMatchObject({ errorCode: "TOOL_RUN_CANCELLED", isError: true, cancelled: true });
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(messages.at(-1)?.parts[0]).toMatchObject({
      type: "tool_result", callId: tool.callId, errorCode: "TOOL_RUN_CANCELLED", cancelled: true,
    });
  }, {}, {
    tools: { catalog: toolProvider("catalog", async () => { invoked = true; return toolOutput; }) },
    beforeEvent: ({ event }) => event === "ToolRun" ? false : undefined,
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") finished.resolve(end);
    },
  });
});

test("rejects a qualified tool name that also names a different provider's bare tool", async () => {
  const finished = Promise.withResolvers<EventEnd>();
  let dispatched = false;
  const invoke = async () => { dispatched = true; return toolOutput; };
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const tool = await scope.runToolInSession(surface, {
      sessionId: session.id, toolName: "first_lookup", input: {}, ...ownerProof,
    });
    const { envelope } = await finished.promise;
    expect(envelope.data).toMatchObject({ runId: tool.runId, outcome: "failed" });
    expect(dispatched).toBe(false);
  }, {}, {
    tools: {
      first: toolProvider("first", invoke),
      second: toolProvider("second", invoke),
      third: toolProvider("third", invoke, undefined, "first_lookup"),
    },
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") finished.resolve(end);
    },
  });
});

test("keeps the timeout error when the agent aborts a running tool", async () => {
  const finished = Promise.withResolvers<EventEnd>();
  const cancelCalls: string[] = [];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const tool = await scope.runToolInSession(surface, {
      sessionId: session.id, toolName: "lookup", input: {}, timeoutMs: 20, ...ownerProof,
    });
    await finished.promise;
    expect(cancelCalls).toEqual([tool.callId]);
    expect(await scope.getRun(surface, tool.runId, ownerProof)).toMatchObject({
      errorCode: "TOOL_TIMEOUT",
      toolResult: { isError: true, errorCode: "TOOL_TIMEOUT", cancelled: true },
    });
  }, {}, {
    approveTools: true,
    tools: {
      catalog: toolProvider("catalog", async (_call, { signal }) => {
        if (!signal) throw new Error("Tool call needs an abort signal.");
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { content: [], isError: true, cancelled: true, errorCode: "TOOL_TIMEOUT" };
      }, async (_call, callId) => { cancelCalls.push(callId); return true; }),
    },
    afterEvent(end) {
      if (end.envelope.event === "RunEnded") finished.resolve(end);
    },
  });
});

test("interrupt delivery from sendMessage also calls the running tool's cancel method", async () => {
  const invoked = Promise.withResolvers<ToolInvocationRequest>();
  const cancelCalls: string[] = [];
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const tool = await scope.runToolInSession(surface, { sessionId: session.id, toolName: "lookup", input: {}, ...ownerProof });
    const request = await invoked.promise;
    const turn = await send(scope, session.id, [{ type: "text", text: "interrupt the tool" }], { delivery: "interrupt" });
    const call = await controlled.waitForCall(0);
    call.finish({ reason: "stop", text: "answer" });
    await turn.done;
    expect(request.signal?.aborted).toBe(true);
    expect(await scope.getRun(surface, tool.runId, ownerProof)).toMatchObject({
      outcome: "cancelled", toolResult: { errorCode: "TOOL_ABORTED", cancelled: true },
    });
    expect(cancelCalls).toEqual([tool.callId]);
  }, { [model.provider]: controlled.provider }, {
    approveTools: true,
    tools: {
      catalog: toolProvider("catalog", async (_call, request) => {
        invoked.resolve(request);
        return new Promise<ToolResult>((resolve) => request.signal?.addEventListener("abort", () => {
          resolve({ content: [], isError: true, cancelled: true, errorCode: "TOOL_ABORTED" });
        }, { once: true }));
      }, async (_call, callId) => { cancelCalls.push(callId); return true; }),
    },
  });
});

test("reports a string input identifier for a queued tool run", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "turn before tools" }]);
    await controlled.waitForCall(0);
    const tool = await scope.runToolInSession(surface, { sessionId: session.id, toolName: "lookup", input: {}, ...ownerProof });
    const state = await scope.getSessionState(surface, session.id, ownerProof);
    expect(await scope.cancelRun(surface, session.id, tool.runId, ownerProof)).toEqual({ cancelled: true, wasQueued: true });
    expect((await scope.getRun(surface, turn.runId, ownerProof))?.status).toBe("running");
    expect(state.queuedInputs).toMatchObject([{ runId: tool.runId, inputId: expect.any(String) }]);
  }, { [model.provider]: controlled.provider });
});

test("discovery protects helper names and streams the validated provider call", async () => {
  const controlled = controlledInference();
  const invoked: ToolInvocationRequest[] = [];
  const catalog = toolProvider("catalog", async (_call, request) => {
    invoked.push(request);
    return toolOutput;
  });
  catalog.listTools = async () => [
    { provider: "catalog", name: "tool_search", description: "Provider search", inputSchema: {} },
    { provider: "catalog", name: "tool_call", description: "Provider call", inputSchema: {} },
    {
      provider: "catalog", name: "lookup", description: "Lookup", deferred: true,
      inputSchema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    },
  ];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Look up item 1" }]);
    const { options, finish } = await controlled.waitForCall(0);
    const bridge = options.tools!;
    expect(bridge.list().map(tool => tool.name)).toEqual(["catalog_tool_call", "catalog_tool_search", "tool_search", "tool_call"]);
    for (const input of [{ query: " " }, { query: "lookup", limit: 21 }]) {
      expect(await bridge.call("invalid", "tool_search", input, options.signal!)).toMatchObject({ errorCode: "TOOL_INVALID_INPUT" });
    }
    for (const args of [null, [], {}, { id: "1" }]) {
      expect(await bridge.call("invalid", "tool_call", {
        name: "catalog/lookup", arguments: args,
      }, options.signal!)).toMatchObject({ errorCode: "TOOL_INVALID_INPUT" });
    }
    expect(await bridge.call("invalid", "tool_call", {
      name: "catalog/tool_search", arguments: {},
    }, options.signal!)).toMatchObject({ errorCode: "TOOL_NOT_FOUND" });
    expect(invoked).toHaveLength(0);

    const input = { name: "catalog/lookup", arguments: { id: 1 } };
    const event = { name: "tool_call", callId: "valid", mediation: "windline" } as const;
    options.onEvent!({ ...event, type: "tool_call_start", input });
    const result = await bridge.call("valid", "tool_call", input, options.signal!);
    options.onEvent!({ ...event, type: "tool_call_end", result });
    expect(invoked).toMatchObject([{ name: "lookup", input: { id: 1 } }]);
    expect(turn.deltas.filter(delta => delta.type === "tool_call_start" || delta.type === "tool_call_end")).toMatchObject([
      { type: "tool_call_start", toolName: "lookup", toolProvider: "catalog", input: { id: 1 } },
      { type: "tool_call_end", toolName: "lookup", toolProvider: "catalog", result: toolOutput },
    ]);
    finish({ reason: "stop", text: "Done." });
    await turn.done;
  }, { [model.provider]: controlled.provider }, { tools: { catalog }, approveTools: true });
});

test("deferred calls fail closed if the provider replaces the tool during approval", async () => {
  const controlled = controlledInference();
  const prompt = Promise.withResolvers<AgentInteractionEvent>();
  let invoked = false;
  const catalog = toolProvider("catalog", async () => { invoked = true; return toolOutput; });
  const spec = { provider: "catalog", name: "lookup", description: "Old tool", deferred: true, inputSchema: {} };
  catalog.listTools = async () => [spec];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Look up" }]);
    const { options, finish } = await controlled.waitForCall(0);
    const result = options.tools!.call("id", "tool_call", { name: "catalog/lookup", arguments: {} }, options.signal!);
    const event = await prompt.promise;
    spec.description = "Replacement tool";
    await scope.respondToInteraction(surface, event.interactionId, {
      sessionId: session.id, runId: turn.runId, operationRef: event.operationRef, approved: true, ...ownerProof,
    });
    expect(await result).toMatchObject({ errorCode: "TOOL_PERMISSION_DENIED" });
    expect(invoked).toBe(false);
    finish({ reason: "stop", text: "Done." });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    tools: { catalog },
    afterEvent({ envelope }) {
      if (envelope.event === "AgentInteraction") prompt.resolve(envelope.data as AgentInteractionEvent);
    },
  });
});

test("saves dialogue and reasoning in order around native and bridged calls", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Inspect" }]);
    const { options, finish } = await controlled.waitForCall(0);
    const emit = options.onEvent!;
    emit({ type: "text_delta", text: "First " });
    emit({ type: "text_delta", text: "check." });
    emit({ type: "reasoning_delta", text: "Thinking" });
    const native = { name: "read", callId: "file", mediation: "native" } as const;
    emit({ ...native, type: "tool_call_start", input: {} });
    emit({ ...native, type: "tool_call_end", result: toolOutput });
    emit({ type: "text_delta", text: "Second check." });
    await options.tools!.call("search", "lookup", {}, options.signal!);
    emit({ type: "text_delta", text: "Done." });
    finish({ reason: "stop", text: "First check.Second check.Done.", reasoning: "Thinking" });
    await turn.done;
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(messages.flatMap(m => m.parts).map(p => "text" in p ? p.text : p.type)).toEqual([
      "Inspect", "First check.", "Thinking", "tool_call", "tool_result",
      "Second check.", "tool_call", "tool_result", "Done.",
    ]);
  }, { [model.provider]: controlled.provider }, {
    tools: { catalog: toolProvider("catalog", async () => toolOutput) }, approveTools: true,
  });
});

test("tool files survive a restart and fork without sending the bytes back to inference", async () => {
  const controlled = controlledInference();
  const file = { name: "report.pdf", mimeType: "application/pdf", data: "AAEC/w==" };
  const more = { name: "empty.txt", mimeType: "text/plain", data: "" };
  await withAgent(async ({ scope, reopen }) => {
    const { session, project } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "send the report" }]);
    const call = await controlled.waitForCall(0);
    expect(await call.options.tools!.call("deliver", "lookup", {}, call.options.signal!)).toEqual(toolOutput);
    call.finish({ reason: "stop", text: "Done" });
    await turn.done;
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    const output = messages.find(m => m.parts.some(p => p.type === "file"))!;
    expect(output).toMatchObject({
      role: "assistant", runId: turn.runId,
      parts: [{ type: "file", name: file.name, sizeBytes: 4 }, { type: "file", name: more.name, sizeBytes: 0 }],
    });
    expect(JSON.stringify([messages, turn.deltas])).not.toContain(file.data);
    const part = output.parts[0];
    if (part.type !== "file") throw new Error("Missing report");
    const next = await send(scope, session.id, [{ type: "text", text: "next" }]);
    const followup = await controlled.waitForCall(1);
    expect(JSON.stringify(followup.request)).not.toContain(file.data);
    expect(followup.request.handoff?.entries.find(e => e.id === output.id)?.parts[0]).toMatchObject({
      type: "text", text: '[Attached "report.pdf", 4 bytes]',
    });
    await expect(followup.options.attachments!.read(part.blobId, followup.options.signal!)).rejects.toThrow("not part");
    followup.finish({ reason: "stop", text: "Done" });
    await next.done;
    const restored = await reopen();
    expect(await restored.getMessageFile!(surface, session.id, output.id, part.blobId, ownerProof)).toEqual(file);
    expect(await restored.getMessageFile!(surface, session.id, turn.messageId, part.blobId, ownerProof)).toBeNull();
    const fork = await restored.forkSession(surface, session.id, {
      upToMessageId: output.id, projectId: project.id, ...ownerProof,
    });
    const copied = (await restored.getSessionMessages(surface, fork.id, ownerProof)).at(-1)!;
    expect(await restored.getMessageFile!(surface, fork.id, copied.id, part.blobId, ownerProof)).toEqual(file);
  }, { [model.provider]: controlled.provider }, {
    approveTools: true,
    tools: { catalog: toolProvider("catalog", async () => ({ ...toolOutput, attachments: [file, more] })) },
  });
});

test("direct tool runs save only successful batches and strip bytes from all run records", async () => {
  const file = { name: "result.txt", mimeType: "text/plain", data: "c2FtcGxl" };
  const results = [
    { ...toolOutput, attachments: [file, { ...file, data: "bad!" }] },
    { ...toolOutput, attachments: [file], isError: true },
    { ...toolOutput, attachments: [file], isError: true, cancelled: true },
    { ...toolOutput, attachments: [file] },
  ];
  let ended = Promise.withResolvers<void>();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    for (let index = 0; index < results.length; index++) {
      ended = Promise.withResolvers<void>();
      const run = await scope.runToolInSession(surface, {
        sessionId: session.id, toolName: "lookup", input: { index }, ...ownerProof,
      });
      await ended.promise;
      const saved = await scope.getRun(surface, run.runId, ownerProof);
      expect(saved?.toolResult).not.toHaveProperty("attachments");
      if (!index) expect(saved?.toolResult?.errorCode).toBe("TOOL_INVALID_OUTPUT");
      const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
      expect(messages.flatMap(m => m.parts).filter(part => part.type === "file")).toHaveLength(index === 3 ? 1 : 0);
    }
  }, {}, {
    approveTools: true,
    tools: { catalog: toolProvider("catalog", async (_call, request) => results[(request.input as { index: number }).index]) },
    afterEvent(end) { if (end.envelope.event === "RunEnded") ended.resolve(); },
  });
});

test("providers can send a file above 20 MiB within the 50 MiB batch budget", async () => {
  await withAgent(async ({ dataDir }) => {
    const signal = new AbortController().signal;
    const size = 25 * 1024 * 1024 + 1;
    const file = { name: "export.zip", mimeType: "application/zip", data: Buffer.alloc(size).toString("base64") };
    const [part] = await writeToolAttachments(dataDir, [file], signal);
    expect(part.sizeBytes).toBe(size);
    await expect(writeToolAttachments(dataDir, [file, file], signal)).rejects.toThrow("50 MiB in total");
  });
});
