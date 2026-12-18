import { expect, test } from "bun:test";
import type { ToolSpec } from "@windline/sdk";
import { ToolSearchIndex } from "../src/tool-search.js";

function spec(
  provider: string,
  name: string,
  description: string,
  inputSchema: unknown = { type: "object", properties: {} },
  optional: Record<string, unknown> = {},
): ToolSpec {
  return { provider, name, description, inputSchema, ...optional } as ToolSpec;
}

test("search tokenizes identifiers, ignores filler words, and returns canonical names", () => {
  const index = new ToolSearchIndex();
  try {
    const tools = [
      spec("google.drive", "createCalendarEvent", "Create an event", {
        type: "object",
        properties: { calendar_id: { type: "string", description: "Calendar to use" } },
      }),
      spec("slack", "post_message", "Post a message"),
    ];

    expect(index.search(tools, "please create calendar event", 5, 100)).toMatchObject({
      tools: [{ name: "google.drive/createCalendarEvent" }],
      truncated: false,
    });
    expect(index.search(tools, "calendar_id", 5, 100).tools.map(({ name }) => name))
      .toEqual(["google.drive/createCalendarEvent"]);
    expect(index.search(tools, "the and with", 5, 100).tools).toEqual([]);
  } finally {
    index.close();
  }
});

test("exact canonical match wins, weighted fields rank matches, and unrelated tools are excluded", () => {
  const index = new ToolSearchIndex();
  try {
    const tools = [
      spec("provider", "other", "A result with calendar and events in the description"),
      spec("provider", "calendar", "A short tool"),
      spec("calendar", "lookup", "A tool with an exact provider match", undefined, { tags: ["calendar"] }),
      spec("unrelated", "search", "Find a person"),
    ];

    const exact = index.search(tools, "provider/other", 5, 100);
    expect(exact.tools[0]?.name).toBe("provider/other");

    const ranked = index.search(tools, "calendar", 5, 1000);
    expect(ranked.tools.map(({ name }) => name)).toEqual([
      "provider/calendar",
      "calendar/lookup",
      "provider/other",
    ]);
    expect(ranked.tools.some(({ name }) => name === "unrelated/search")).toBe(false);
  } finally {
    index.close();
  }
});

test("tag weighting beats description-only matches and malformed optional tags are ignored", () => {
  const index = new ToolSearchIndex();
  try {
    const tools = [
      spec("p", "first", "quartz is mentioned here"),
      spec("p", "second", "Nothing relevant", undefined, { tags: ["quartz"] }),
      spec("p", "third", "Nothing relevant", undefined, { tags: "quartz" }),
    ];
    expect(index.search(tools, "quartz", 5, 100).tools.map(({ name }) => name))
      .toEqual(["p/second", "p/first"]);
  } finally {
    index.close();
  }
});

test("ranks name, tags, provider, description, and input fields by their configured weights", () => {
  const index = new ToolSearchIndex();
  try {
    const tools = [
      spec("a", "opal", "", { type: "object", properties: {} }),
      spec("opal", "lookup", "", { type: "object", properties: {} }),
      spec("c", "lookup", "", { type: "object", properties: {} }, { tags: ["opal"] }),
      spec("d", "lookup", "opal", { type: "object", properties: {} }),
      spec("e", "lookup", "", { type: "object", properties: { opal: { type: "string" } } }),
    ];

    expect(index.search(tools, "opal", 5, 1000).tools.map(({ name }) => name)).toEqual([
      "a/opal",
      "c/lookup",
      "opal/lookup",
      "d/lookup",
      "e/lookup",
    ]);
  } finally {
    index.close();
  }
});

test("rebuilds its cache when the searchable catalog changes", () => {
  const index = new ToolSearchIndex();
  try {
    const original = [spec("p", "lookup", "Find a person")];
    expect(index.search(original, "person", 5, 100).tools).toHaveLength(1);

    const changed = [spec("p", "lookup", "Find a calendar")];
    expect(index.search(changed, "person", 5, 100).tools).toEqual([]);
    expect(index.search(changed, "calendar", 5, 100).tools[0]?.description).toBe("Find a calendar");
  } finally {
    index.close();
  }
});

test("keeps complete schemas within the byte budget and reports omitted results", () => {
  const index = new ToolSearchIndex();
  try {
    const tools = [
      spec("p", "first", "Find quartz", {
        type: "object",
        properties: { query: { type: "string", description: "Search text" } },
      }),
      spec("p", "second", "Find quartz", {
        type: "object",
        properties: { query: { type: "string", description: "x".repeat(100) } },
      }),
    ];
    const firstOnly = {
      tools: [{ name: "p/first", description: "Find quartz", inputSchema: tools[0]!.inputSchema }],
      truncated: true,
    };
    const budget = Math.ceil(new TextEncoder().encode(JSON.stringify(firstOnly)).byteLength / 4);
    const result = index.search(tools, "quartz", 5, budget);

    expect(result).toEqual(firstOnly);
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(budget * 4);
  } finally {
    index.close();
  }
});

test("indexes properties in composed schemas and treats query operators as text", () => {
  const index = new ToolSearchIndex();
  try {
    const tools = [spec("p", "one", "First", {
      anyOf: [{ properties: { postalCode: { description: "Shipping destination" } } }],
    }), spec("q", "two", "Second")];
    expect(index.search(tools, '"postal_code" OR (shipping:*', 5, 1000).tools.map(t => t.name)).toEqual(["p/one"]);
    expect(index.search(tools, "... () *", 5, 1000).tools).toEqual([]);
  } finally {
    index.close();
  }
});
