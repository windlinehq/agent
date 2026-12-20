import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import type { InferenceToolSpec, ToolResult, ToolSpec } from "@windline/sdk";
import type { DiscoverySettings } from "./config.js";
import type { ToolSearchIndex } from "./tool-search.js";

const MAX_VALIDATOR_CACHE = 256;
const validatorCache = new Map<string, ValidateFunction | null>();

export type ResolvedTool = { provider: string; spec: ToolSpec };
export type TurnToolCatalog = {
  specs: InferenceToolSpec[];
  routes: Map<string, ResolvedTool>;
  deferred: Map<string, ResolvedTool>;
  settings: DiscoverySettings;
};

export function isDeferred(tool: ToolSpec, settings: DiscoverySettings): boolean {
  if (!settings.enabled) return false;
  if (settings.alwaysExpose.length === 0 && settings.alwaysDefer.length === 0) return tool.deferred === true;
  const full = `${tool.provider}/${tool.name}`;
  const wildcard = `${tool.provider}/*`;
  for (let i = 0; i < settings.alwaysExpose.length; i++) {
    const pattern = settings.alwaysExpose[i]!;
    if (pattern === tool.name || pattern === full || pattern === wildcard) return false;
  }
  if (tool.deferred === true) return true;
  for (let i = 0; i < settings.alwaysDefer.length; i++) {
    const pattern = settings.alwaysDefer[i]!;
    if (pattern === tool.name || pattern === full || pattern === wildcard) return true;
  }
  return false;
}

function discoverySpecs(deferred: Map<string, ResolvedTool>, settings: DiscoverySettings): InferenceToolSpec[] {
  const counts = new Map<string, number>();
  for (const { provider } of deferred.values()) counts.set(provider, (counts.get(provider) ?? 0) + 1);
  const sources = [...counts].map(([name, count]) => `${name} (${count})`).join(", ");
  return [{
    name: "tool_search",
    description: "Find additional tools by keyword. Returns provider/tool names and input schemas for tool_call. " +
      "Available sources: " + (sources.length <= 1024 ? sources : sources.slice(0, 1021) + "..."),
    inputSchema: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 512 },
        limit: { type: "integer", minimum: 1, maximum: settings.maxLimit, default: settings.defaultLimit },
      },
    },
  }, {
    name: "tool_call",
    description: "Call a deferred tool by exact provider/tool name. Use tool_search if you need the name or input schema.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["name", "arguments"],
      properties: {
        name: { type: "string", minLength: 1 },
        arguments: { type: "object", additionalProperties: true },
      },
    },
  }];
}

export function buildToolCatalog(eligible: ToolSpec[], settings: DiscoverySettings): TurnToolCatalog {
  const routes = new Map<string, ResolvedTool>();
  const deferred = new Map<string, ResolvedTool>();
  const specs: InferenceToolSpec[] = [];
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const spec of eligible) {
    const key = `${spec.provider}/${spec.name}`;
    if (seen.has(key)) throw new TypeError(`Duplicate tool ${key}.`);
    seen.add(key);
    counts.set(spec.name, (counts.get(spec.name) ?? 0) + 1);
    if (isDeferred(spec, settings)) {
      deferred.set(key, { provider: spec.provider, spec });
    }
  }

  // Resolve collisions against the whole eligible catalog, including hidden schemas.
  const helpers = deferred.size ? discoverySpecs(deferred, settings) : [];
  for (const spec of eligible) {
    const provider = spec.provider;
    if (deferred.has(`${provider}/${spec.name}`)) continue;
    const name = counts.get(spec.name) === 1 && !helpers.some(helper => helper.name === spec.name)
      ? spec.name
      : `${provider}_${spec.name}`;
    if (routes.has(name) || helpers.some(helper => helper.name === name)) {
      throw new TypeError(`Tool name ${JSON.stringify(name)} is ambiguous after provider qualification.`);
    }
    routes.set(name, { provider, spec });
    specs.push({ name, description: spec.description, inputSchema: spec.inputSchema });
  }
  return { specs: specs.concat(helpers), routes, deferred, settings };
}

export function searchTools(
  index: ToolSearchIndex, tools: ToolSpec[], input: Record<string, unknown>, settings: DiscoverySettings,
): { result: ToolResult; history: ToolResult } {
  const { query, limit = settings.defaultLimit } = input;
  if (typeof query !== "string" || !query.trim() || query.length > 512 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > settings.maxLimit ||
      Object.keys(input).some(key => key !== "query" && key !== "limit")) {
    const error: ToolResult = {
      isError: true, errorCode: "TOOL_INVALID_INPUT",
      content: [{ type: "text", text: `Provide a nonempty query of up to 512 characters and an optional limit from 1 to ${settings.maxLimit}.` }],
    };
    return { result: error, history: error };
  }
  const matches = index.search(tools, query.trim(), limit, settings.maxResultTokens);
  // Keep deferred schemas in the current inference request only.
  const summary = { tools: matches.tools.map(({ name }) => ({ name })), truncated: matches.truncated };
  return {
    result: { content: [{ type: "text", text: JSON.stringify(matches) }] },
    history: { content: [{ type: "text", text: JSON.stringify(summary) }] },
  };
}

// The inference adapter can validate only the outer tool_call envelope.
export function validToolArguments(spec: ToolSpec, input: Record<string, unknown>): boolean {
  let key: string;
  try {
    key = JSON.stringify(spec.inputSchema);
  } catch {
    return false;
  }
  let validate = validatorCache.get(key);
  if (validate !== undefined) {
    // Refresh LRU order.
    validatorCache.delete(key);
    validatorCache.set(key, validate);
  } else {
    try {
      // Fresh Ajv instance per unique schema keeps $id namespaces completely isolated.
      const compiled = new Ajv2020({ strict: false, validateFormats: false, ownProperties: true }).compile(spec.inputSchema);
      validate = "$async" in compiled ? null : compiled;
    } catch {
      validate = null;
    }
    validatorCache.set(key, validate);
    if (validatorCache.size > MAX_VALIDATOR_CACHE) {
      const oldest = validatorCache.keys().next().value;
      if (oldest !== undefined) validatorCache.delete(oldest);
    }
  }
  if (!validate) return false;
  try {
    return validate(input) === true;
  } catch {
    return false;
  }
}
