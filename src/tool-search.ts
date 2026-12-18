import { Database } from "bun:sqlite";
import type { ToolSpec } from "@windline/sdk";

const fillerWords = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "for", "from",
  "i", "in", "into", "is", "it", "me", "my", "of", "on", "or", "please", "show",
  "that", "the", "this", "to", "tool", "tools", "want", "with", "you",
]);

function tokens(value: string): string[] {
  const splitIdentifiers = value
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
    .replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, "$1 $2");
  return (splitIdentifiers.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((token) => token.toLowerCase())
    .filter((token) => !fillerWords.has(token));
}

function inputPropertyText(inputSchema: unknown): string {
  const parts: string[] = [];
  const seen = new WeakSet<object>();

  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }

    const schema = value as Record<string, unknown>;
    const properties = schema.properties;
    if (properties && typeof properties === "object" && !Array.isArray(properties)) {
      for (const [propertyName, propertySchema] of Object.entries(properties)) {
        parts.push(propertyName);
        if (propertySchema && typeof propertySchema === "object" && !Array.isArray(propertySchema)) {
          const description = (propertySchema as Record<string, unknown>).description;
          if (typeof description === "string") parts.push(description);
          visit(propertySchema);
        }
      }
    }

    if (schema.$defs && typeof schema.$defs === "object") Object.values(schema.$defs).forEach(visit);
    for (const key of ["items", "prefixItems", "additionalProperties", "allOf", "anyOf", "oneOf", "not", "if", "then", "else"]) {
      visit(schema[key]);
    }
  };

  visit(inputSchema);
  return tokens(parts.join(" ")).join(" ");
}

/** An in-memory, per-instance FTS index for deferred tool discovery. */
export class ToolSearchIndex {
  private readonly database = new Database(":memory:");
  private readonly insertTool: ReturnType<Database["query"]>;
  private readonly searchTools: ReturnType<Database["query"]>;
  private catalogSignature: string | undefined;
  private closed = false;

  constructor() {
    this.database.exec(`
      CREATE VIRTUAL TABLE tool_search USING fts5(
        canonical_name UNINDEXED,
        name,
        provider,
        tags,
        description,
        input
      )
    `);
    this.insertTool = this.database.query(
      "INSERT INTO tool_search (rowid, canonical_name, name, provider, tags, description, input) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    this.searchTools = this.database.query(
      `SELECT rowid FROM tool_search WHERE tool_search MATCH ?
       ORDER BY bm25(tool_search, 0, 8, 3, 5, 2, 1), canonical_name LIMIT ?`,
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  search(
    tools: readonly ToolSpec[],
    query: string,
    limit: number,
    maxResultTokens: number,
  ): {
    tools: Array<{ name: string; description: string; inputSchema: ToolSpec["inputSchema"] }>;
    truncated: boolean;
  } {
    if (this.closed) throw new Error("ToolSearchIndex is closed");

    // Compare the visible catalog before tokenizing. Permissions can differ between turns.
    const nextSignature = JSON.stringify(tools.map(({ provider, name, tags, description, inputSchema }) =>
      [provider, name, tags, description, inputSchema]));
    if (nextSignature !== this.catalogSignature) {
      this.database.transaction(() => {
        this.database.exec("DELETE FROM tool_search");
        for (const [index, tool] of tools.entries()) {
          const tags = Array.isArray(tool.tags) ? tool.tags.filter(tag => typeof tag === "string") : [];
          this.insertTool.run(
            index + 1, `${tool.provider}/${tool.name}`,
            tokens(tool.name).join(" "), tokens(tool.provider).join(" "),
            tokens(tags.join(" ")).join(" "), tokens(tool.description).join(" "),
            inputPropertyText(tool.inputSchema),
          );
        }
      })();
      this.catalogSignature = nextSignature;
    }

    // Exact names also work when the entire identifier consists of filler words.
    const exact = tools.findIndex(tool => `${tool.provider}/${tool.name}` === query.trim());
    const ranked = exact < 0 ? [] : [exact];
    const terms = [...new Set(tokens(query))];
    if (terms.length) {
      const expression = terms.map(term => `"${term}"`).join(" OR ");
      const rows = this.searchTools.all(expression, limit + 1) as { rowid: number }[];
      for (const { rowid } of rows) {
        if (rowid - 1 !== exact) ranked.push(rowid - 1);
      }
    }

    const maxBytes = Math.max(0, Math.floor(maxResultTokens * 4));
    const selected: Array<{ name: string; description: string; inputSchema: ToolSpec["inputSchema"] }> = [];
    let truncated = ranked.length > limit;

    for (const index of ranked.slice(0, limit)) {
      const tool = tools[index];
      if (!tool) continue;
      const candidate = {
        name: `${tool.provider}/${tool.name}`,
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
      const proposed = [...selected, candidate];
      if (Buffer.byteLength(JSON.stringify({ tools: proposed, truncated })) <= maxBytes) {
        selected.push(candidate);
      } else {
        truncated = true;
      }
    }

    return { tools: selected, truncated };
  }
}
