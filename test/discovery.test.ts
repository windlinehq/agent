import { expect, test } from "bun:test";
import type { EventEnd, ToolResult, ToolSpec, ToolsScopeProvider } from "@windline/sdk";
import { controlledInference, createSession, model, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

const output: ToolResult = { content: [{ type: "text", text: "provider result" }] };
const schema = { type: "object", properties: { query: { type: "string" } } };

function spec(provider: string, name: string, options: Partial<ToolSpec> = {}): ToolSpec {
  return {
    provider,
    name,
    description: `${name} tool description`,
    inputSchema: schema,
    ...options,
  };
}

function providerWithTools(
  provider: string,
  specs: ToolSpec[],
  invoke: ToolsScopeProvider["invokeTool"],
): ToolsScopeProvider {
  const result = toolProvider(provider, invoke);
  result.listTools = async () => specs;
  return result;
}

function parseSearchResult(result: ToolResult) {
  expect(result.isError).not.toBe(true);
  const text = result.content.find((part) => part.type === "text");
  expect(text?.type).toBe("text");
  return JSON.parse(text!.text) as {
    tools: Array<{ name: string; description: string; inputSchema: unknown }>;
    truncated: boolean;
  };
}

test("searches and calls a deferred tool in the same turn through the real ToolRun path", async () => {
  const controlled = controlledInference();
  const events: EventEnd[] = [];
  const invoked: Array<{ name: string; input: unknown }> = [];
  const toolSpecs = [
    spec("calendar", "forecast", { deferred: true, description: "Weather forecast lookup", inputSchema: schema }),
    spec("calendar", "weather_alerts", { deferred: true, description: "Weather alerts lookup", inputSchema: schema }),
  ];

  await withAgent(async ({ scope, reopen }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Find the weather forecast." }]);
    const call = await controlled.waitForCall(0);
    const bridge = call.options.tools!;

    expect(bridge.list().map(({ name }) => name)).toContain("tool_search");
    expect(bridge.list().map(({ name }) => name)).toContain("tool_call");
    expect(bridge.list().map(({ name }) => name)).not.toContain("calendar/forecast");
    expect(bridge.list().map(({ name }) => name)).not.toContain("forecast");
    expect((await bridge.call("not-direct", "forecast", {}, call.options.signal!)).errorCode).toBe("TOOL_NOT_FOUND");

    const search = parseSearchResult(await bridge.call(
      "search-call", "tool_search", { query: "calendar/forecast", limit: 1 }, call.options.signal!,
    ));
    expect(search).toMatchObject({
      tools: [{ name: "calendar/forecast", description: "Weather forecast lookup", inputSchema: schema }],
      truncated: true,
    });
    expect(events.filter(({ envelope }) => envelope.event === "AgentInteraction")).toEqual([]);

    const result = await bridge.call("deferred-call", "tool_call", {
      name: "calendar/forecast", arguments: { query: "Boston" },
    }, call.options.signal!);
    expect(result.isError).not.toBe(true);
    expect(invoked).toEqual([{ name: "forecast", input: { query: "Boston" } }]);

    const interaction = events.find(({ envelope }) => envelope.event === "AgentInteraction");
    expect(interaction?.envelope.data).toMatchObject({
      kind: "approval",
      operationRef: { kind: "tool_call", id: "deferred-call" },
      metadata: { toolProvider: "calendar", toolName: "forecast" },
    });
    const toolRun = events.find(({ envelope }) => envelope.event === "ToolRun");
    expect(toolRun?.envelope.data).toMatchObject({ callId: "deferred-call", toolProvider: "calendar", toolName: "forecast" });
    expect(toolRun?.result).toMatchObject({ toolProvider: "calendar", toolName: "forecast", isError: false });
    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    const calls = messages.flatMap(({ parts }) => parts).filter(part => part.type === "tool_call");
    expect(calls.map(part => part.callId)).toEqual(["search-call", "deferred-call"]);
    expect(calls[0]).toMatchObject({
      name: "tool_search", mediation: "windline", input: { query: "calendar/forecast", limit: 1 },
    });
    expect(messages.flatMap(({ parts }) => parts)).toContainEqual(expect.objectContaining({
      type: "tool_result", callId: "search-call", name: "tool_search",
      content: [{ type: "text", text: JSON.stringify({ tools: [{ name: "calendar/forecast" }], truncated: true }) }],
    }));
    expect(JSON.stringify(messages)).not.toContain("inputSchema");
    expect(messages.flatMap(({ parts }) => parts)).toContainEqual(expect.objectContaining({
      type: "tool_call", provider: "calendar", name: "forecast", input: { query: "Boston" },
    }));
    expect(messages.flatMap(({ parts }) => parts)).toContainEqual(expect.objectContaining({
      type: "tool_result", name: "forecast", content: output.content,
    }));

    call.finish({ reason: "stop", text: "Done." });
    await turn.done;
    const history = await (await reopen()).getSessionMessages(surface, session.id, ownerProof);
    expect(history.slice(0, messages.length)).toEqual(messages);
  }, { [model.provider]: controlled.provider }, {
    approveTools: true,
    tools: {
      calendar: providerWithTools("calendar", toolSpecs, async (_call, request) => {
        invoked.push({ name: request.name, input: request.input });
        return output;
      }),
    },
    afterEvent(end) {
      if (end.envelope.event === "AgentInteraction" || end.envelope.event === "ToolRun") events.push(end);
    },
  });
});

test("a cancelled search keeps its start position ahead of an overlapping tool", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Check the weather." }]);
    const { options, finish } = await controlled.waitForCall(0);
    const controller = new AbortController();
    const search = options.tools!.call("search", "tool_search", { query: "weather" }, controller.signal);
    const native = { callId: "read", name: "read", mediation: "native" } as const;
    options.onEvent!({ ...native, type: "tool_call_start", input: {} });
    controller.abort();
    expect(await search).toMatchObject({ cancelled: true });
    options.onEvent!({ ...native, type: "tool_call_end", result: output });
    finish({ reason: "stop", text: "Done." });
    await turn.done;

    const messages = await scope.getSessionMessages(surface, session.id, ownerProof);
    expect(messages.flatMap(m => m.parts).filter(p => "callId" in p)).toMatchObject([
      { type: "tool_call", callId: "search" },
      { type: "tool_call", callId: "read" },
      { type: "tool_result", callId: "search", cancelled: true },
      { type: "tool_result", callId: "read" },
    ]);
  }, { [model.provider]: controlled.provider }, {
    tools: { calendar: providerWithTools("calendar", [spec("calendar", "forecast", { deferred: true })], async () => output) },
  });
});

test("the next turn rebuilds the deferred tool catalog after a provider is added", async () => {
  const controlled = controlledInference();
  const tools: Record<string, ToolsScopeProvider> = {
    calendar: providerWithTools("calendar", [spec("calendar", "old_lookup", {
      deferred: true, description: "Find an old calendar entry",
    })], async () => output),
  };

  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const first = await send(scope, session.id, [{ type: "text", text: "Search the old catalog." }]);
    const firstCall = await controlled.waitForCall(0);
    const firstSearch = parseSearchResult(await firstCall.options.tools!.call(
      "first-search", "tool_search", { query: "old_lookup" }, firstCall.options.signal!,
    ));
    expect(firstSearch.tools.map(({ name }) => name)).toEqual(["calendar/old_lookup"]);
    firstCall.finish({ reason: "stop", text: "Done." });
    await first.done;

    tools.late = providerWithTools("late", [spec("late", "fresh_lookup", {
      deferred: true, description: "Find a fresh calendar entry",
    })], async () => output);
    const second = await send(scope, session.id, [{ type: "text", text: "Search the updated catalog." }]);
    const secondCall = await controlled.waitForCall(1);
    const secondSearch = parseSearchResult(await secondCall.options.tools!.call(
      "second-search", "tool_search", { query: "fresh_lookup" }, secondCall.options.signal!,
    ));
    expect(secondSearch.tools.map(({ name }) => name)).toContain("late/fresh_lookup");
    secondCall.finish({ reason: "stop", text: "Done." });
    await second.done;
  }, { [model.provider]: controlled.provider }, { tools });
});

test("filters deferred discovery by exposure and permission, and exact calls do not need a prior search", async () => {
  const controlled = controlledInference();
  let invoked = 0;
  const ownerGrants = [
    "agent.projects.read", "agent.projects.write", "agent.sessions.create", "agent.sessions.*", "inference.run",
    "tools.calendar.public",
  ];
  const availableSpecs = [
    spec("calendar", "public_entry", { deferred: true, permission: "tools.calendar.public" }),
    spec("calendar", "hidden_entry", { deferred: true, permission: "tools.calendar.public" }),
    spec("calendar", "permission_denied_entry", { deferred: true, permission: "tools.calendar.denied" }),
  ];
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Use the public entry." }]);
    const call = await controlled.waitForCall(0);
    const bridge = call.options.tools!;

    // This exact qualified tool call succeeds without a preceding tool_search.
    const direct = await bridge.call("direct-call", "tool_call", {
      name: "calendar/public_entry", arguments: { query: "known" },
    }, call.options.signal!);
    expect(direct.isError).not.toBe(true);
    expect(invoked).toBe(1);

    const search = parseSearchResult(await bridge.call(
      "search-call", "tool_search", { query: "entry" }, call.options.signal!,
    ));
    expect(search.tools.map(({ name }) => name)).toEqual(["calendar/public_entry"]);
    expect(JSON.stringify(search)).not.toContain("hidden_entry");
    expect(JSON.stringify(search)).not.toContain("permission_denied_entry");
    expect(JSON.stringify(bridge.list())).not.toContain("hidden_entry");
    expect(JSON.stringify(bridge.list())).not.toContain("permission_denied_entry");
    expect(bridge.list().map(({ name }) => name)).not.toContain("calendar/public_entry");
    expect(bridge.list().map(({ name }) => name)).not.toContain("public_entry");

    const hidden = await bridge.call("hidden-call", "tool_call", {
      name: "calendar/hidden_entry", arguments: { query: "secret" },
    }, call.options.signal!);
    expect(hidden.isError).toBe(true);
    expect(invoked).toBe(1);

    const removed = availableSpecs.splice(0, 1);
    const stale = await bridge.call("stale-call", "tool_call", {
      name: "calendar/public_entry", arguments: { query: "no longer registered" },
    }, call.options.signal!);
    expect(stale.isError).toBe(true);
    expect(invoked).toBe(1);

    call.finish({ reason: "stop", text: "Done." });
    await turn.done;

    availableSpecs.unshift(...removed);
    ownerGrants.splice(ownerGrants.indexOf("tools.calendar.public"), 1);
    const nextTurn = await send(scope, session.id, [{ type: "text", text: "The permission was removed." }]);
    const nextCall = await controlled.waitForCall(1);
    const nextNames = nextCall.options.tools?.list().map(({ name }) => name) ?? [];
    expect(nextNames).not.toContain("tool_search");
    expect(nextNames).not.toContain("tool_call");
    nextCall.finish({ reason: "stop", text: "Done." });
    await nextTurn.done;
  }, { [model.provider]: controlled.provider }, {
    approveTools: true,
    config: { exposedTools: ["calendar/public_entry", "calendar/permission_denied_entry"] },
    userGrants: { "owner-user": ownerGrants },
    tools: {
      calendar: providerWithTools("calendar", availableSpecs, async () => { invoked++; return output; }),
    },
  });
});

test("discovery overrides expose and defer provider wildcard matches", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Discover the deferred shell tool." }]);
    const call = await controlled.waitForCall(0);
    const bridge = call.options.tools!;

    expect(bridge.list().map(({ name }) => name)).toContain("lookup");
    expect(bridge.list().map(({ name }) => name)).not.toContain("run");
    expect(parseSearchResult(await bridge.call(
      "search-call", "tool_search", { query: "shell" }, call.options.signal!,
    )).tools.map(({ name }) => name)).toEqual(["shell/run"]);

    call.finish({ reason: "stop", text: "Done." });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    config: {
      discovery: {
        enabled: true,
        alwaysExpose: ["calendar/*"],
        alwaysDefer: ["shell/*", "calendar/lookup"],
      },
    },
    tools: {
      calendar: providerWithTools("calendar", [spec("calendar", "lookup", { deferred: true })], async () => output),
      shell: providerWithTools("shell", [spec("shell", "run")], async () => output),
    },
  });
});

test("disabling discovery removes the discovery helpers and exposes deferred specs normally", async () => {
  const controlled = controlledInference();
  await withAgent(async ({ scope }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Use the deferred tool." }]);
    const call = await controlled.waitForCall(0);
    const names = call.options.tools!.list().map(({ name }) => name);

    expect(names).toContain("later");
    expect(names).not.toContain("tool_search");
    expect(names).not.toContain("tool_call");
    call.finish({ reason: "stop", text: "Done." });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    config: { discovery: { enabled: false } },
    tools: {
      catalog: providerWithTools("catalog", [spec("catalog", "later", { deferred: true })], async () => output),
    },
  });
});

test("refreshes search results within a turn while the inference tool list stays fixed", async () => {
  const controlled = controlledInference();
  const available = [spec("catalog", "find_old", { deferred: true })];
  await withAgent(async ({ scope, agent }) => {
    const { session } = await createSession(scope);
    const turn = await send(scope, session.id, [{ type: "text", text: "Find an entry" }]);
    const { options, finish } = await controlled.waitForCall(0);
    const bridge = options.tools!;
    const initial = bridge.list();
    expect(initial.map(tool => tool.name)).toEqual(["tool_search", "tool_call"]);
    expect(initial[0]?.description).toContain("catalog (1)");
    expect(initial[0]?.inputSchema).toMatchObject({ properties: { limit: { default: 1, maximum: 1 } } });
    const search = async (id: string) => parseSearchResult(
      await bridge.call(id, "tool_search", { query: "find" }, options.signal!),
    );
    expect((await search("old")).tools.map(tool => tool.name)).toEqual(["catalog/find_old"]);
    available.splice(0, 1, spec("catalog", "find_b", { deferred: true }), spec("catalog", "find_a", { deferred: true }));
    agent.invalidateToolIndex();
    expect(await search("new")).toMatchObject({ tools: [{ name: "catalog/find_a" }], truncated: true });
    expect(bridge.list()).toEqual(initial);
    finish({ reason: "stop", text: "Done." });
    await turn.done;
  }, { [model.provider]: controlled.provider }, {
    config: { discovery: { maxLimit: 1 } },
    tools: { catalog: providerWithTools("catalog", available, async () => output) },
  });
});
