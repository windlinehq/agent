import {
  inferencePermissions,
  type ApprovalMode,
  type ConfigDetails,
  type ConfigOption,
  type ConfigRecord,
  type ConfigExtension,
  type ModelInfo,
  type ModelRef,
  type PluginContext,
  type ToolSpec,
} from "@windline/sdk";
import { isApprovalMode, type ApprovalTarget } from "./approvals.js";

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export function modelKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

export type DiscoverySettings = {
  enabled: boolean;
  defaultLimit: number;
  maxLimit: number;
  maxResultTokens: number;
  alwaysExpose: string[];
  alwaysDefer: string[];
};

export type ModelCatalogOverride = {
  provider: string;
  id: string;
  show?: boolean;
  contextWindow?: number;
  efforts?: NonNullable<ModelInfo["efforts"]>;
};

export type ModelCatalogConfig = {
  overrides: ModelCatalogOverride[];
  custom: ModelInfo[];
};

export type AgentConfigValues = {
  defaultModel?: ModelRef;
  utilityModel?: ModelRef;
  utilityModelEnabled: boolean;
  summarizerModel?: ModelRef;
  modelCatalog: ModelCatalogConfig;
  hiddenModels: string[];
  hiddenTools: string[];
  exposedTools?: string[];
  defaultApprovalMode: ApprovalMode;
  autoApproveTools: ApprovalTarget[];
  allowUnmediatedNativeTools: boolean;
  queueMode: "queue" | "interrupt";
  interactionTimeoutMs: number;
  compactionThreshold: number;
  discovery: DiscoverySettings;
};

const DEFAULT_INTERACTION_TIMEOUT_MS = 5 * 60_000;
const MAX_INTERACTION_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_COMPACTION_THRESHOLD = 0.8;
const MAX_DISCOVERY_LIMIT = 20;
const MAX_DISCOVERY_RESULT_TOKENS = 16_384;
const MAX_DISCOVERY_PATTERNS = 20;
const MAX_DISCOVERY_PATTERN_LENGTH = 128;
const DISCOVERY_PATTERN = /^[^/\s*]+(?:\/(?:[^/\s*]+|\*))?$/;
const DEFAULT_DISCOVERY_SETTINGS: DiscoverySettings = {
  enabled: true,
  defaultLimit: 8,
  maxLimit: 20,
  maxResultTokens: 4_096,
  alwaysExpose: [],
  alwaysDefer: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModelRef(value: unknown, field: string): ModelRef | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.provider !== "string" || !value.provider.trim() ||
      typeof value.model !== "string" || !value.model.trim()) {
    throw new Error(`Invalid Agent ${field}.`);
  }
  if (value.effort !== undefined && !REASONING_EFFORTS.includes(value.effort as typeof REASONING_EFFORTS[number])) {
    throw new Error(`Invalid Agent ${field} reasoning effort.`);
  }
  if (value.fast !== undefined && typeof value.fast !== "boolean") throw new Error(`Invalid Agent ${field} fast mode.`);
  return {
    provider: value.provider,
    model: value.model,
    ...(value.effort === undefined ? {} : { effort: value.effort as ModelRef["effort"] }),
    ...(value.fast === undefined ? {} : { fast: value.fast }),
  };
}

function parseStringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim()) ||
      new Set(value).size !== value.length) {
    throw new Error(`Invalid Agent ${field}.`);
  }
  return [...value] as string[];
}

function parseDiscoverySettings(value: unknown): DiscoverySettings {
  if (value === undefined) return structuredClone(DEFAULT_DISCOVERY_SETTINGS);
  if (!isRecord(value)) throw new Error("Invalid Agent discovery config.");
  const fields = ["enabled", "defaultLimit", "maxLimit", "maxResultTokens", "alwaysExpose", "alwaysDefer"] as const;
  if (Object.keys(value).some((key) => !fields.includes(key as typeof fields[number]))) {
    throw new Error("Invalid Agent discovery config.");
  }

  const enabled = value.enabled ?? DEFAULT_DISCOVERY_SETTINGS.enabled;
  const defaultLimit = value.defaultLimit ?? DEFAULT_DISCOVERY_SETTINGS.defaultLimit;
  const maxLimit = value.maxLimit ?? DEFAULT_DISCOVERY_SETTINGS.maxLimit;
  const maxResultTokens = value.maxResultTokens ?? DEFAULT_DISCOVERY_SETTINGS.maxResultTokens;
  const alwaysExpose = value.alwaysExpose ?? DEFAULT_DISCOVERY_SETTINGS.alwaysExpose;
  const alwaysDefer = value.alwaysDefer ?? DEFAULT_DISCOVERY_SETTINGS.alwaysDefer;
  if (typeof enabled !== "boolean" || typeof defaultLimit !== "number" || !Number.isSafeInteger(defaultLimit) ||
      defaultLimit < 1 || defaultLimit > MAX_DISCOVERY_LIMIT || typeof maxLimit !== "number" ||
      !Number.isSafeInteger(maxLimit) || maxLimit < 1 || maxLimit > MAX_DISCOVERY_LIMIT ||
      typeof maxResultTokens !== "number" || !Number.isSafeInteger(maxResultTokens) ||
      maxResultTokens < 1 || maxResultTokens > MAX_DISCOVERY_RESULT_TOKENS) {
    throw new Error("Invalid Agent discovery config.");
  }
  const patterns = (items: unknown): string[] => {
    if (!Array.isArray(items) || items.length > MAX_DISCOVERY_PATTERNS ||
        items.some((item) => typeof item !== "string" || item.length < 1 || item.length > MAX_DISCOVERY_PATTERN_LENGTH ||
          Buffer.byteLength(item, "utf8") > MAX_DISCOVERY_PATTERN_LENGTH * 4 || !DISCOVERY_PATTERN.test(item)) ||
        new Set(items).size !== items.length) {
      throw new Error("Invalid Agent discovery patterns.");
    }
    return [...items] as string[];
  };
  return {
    enabled,
    defaultLimit: Math.min(defaultLimit, maxLimit),
    maxLimit,
    maxResultTokens,
    alwaysExpose: patterns(alwaysExpose),
    alwaysDefer: patterns(alwaysDefer),
  };
}

function parseModelCatalog(value: unknown): ModelCatalogConfig {
  if (value === undefined) return { overrides: [], custom: [] };
  if (!isRecord(value)) throw new Error("Invalid Agent model catalog.");
  const rawOverrides = value.overrides ?? [];
  const rawCustom = value.custom ?? [];
  if (!Array.isArray(rawOverrides) || !Array.isArray(rawCustom) ||
      Object.keys(value).some((key) => key !== "overrides" && key !== "custom")) {
    throw new Error("Invalid Agent model catalog.");
  }

  const overrideKeys = new Set<string>();
  const overrides = rawOverrides.map((entry): ModelCatalogOverride => {
    if (!isRecord(entry) || typeof entry.provider !== "string" || !entry.provider.trim() ||
        typeof entry.id !== "string" || !entry.id.trim() ||
        (entry.show !== undefined && typeof entry.show !== "boolean") ||
        (entry.contextWindow !== undefined && (typeof entry.contextWindow !== "number" || !Number.isFinite(entry.contextWindow) || entry.contextWindow < 1)) ||
        (entry.efforts !== undefined && (!Array.isArray(entry.efforts) || entry.efforts.some((effort) =>
          !REASONING_EFFORTS.includes(effort as typeof REASONING_EFFORTS[number]))))) {
      throw new Error("Invalid Agent model catalog override.");
    }
    const key = modelKey(entry.provider, entry.id);
    if (overrideKeys.has(key)) throw new Error("Duplicate Agent model catalog override.");
    overrideKeys.add(key);
    return {
      provider: entry.provider,
      id: entry.id,
      ...(entry.show === undefined ? {} : { show: entry.show }),
      ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
      ...(entry.efforts === undefined ? {} : { efforts: [...entry.efforts] as ModelCatalogOverride["efforts"] }),
    };
  });

  const customKeys = new Set<string>();
  const custom = rawCustom.map((entry): ModelInfo => {
    if (!isRecord(entry) || typeof entry.provider !== "string" || !entry.provider.trim() ||
        typeof entry.id !== "string" || !entry.id.trim() || typeof entry.label !== "string" || !entry.label.trim() ||
        typeof entry.supportsTools !== "boolean" ||
        (entry.contextWindow !== undefined && (typeof entry.contextWindow !== "number" || !Number.isFinite(entry.contextWindow) || entry.contextWindow < 1)) ||
        (entry.maxOutputTokens !== undefined && (typeof entry.maxOutputTokens !== "number" || !Number.isFinite(entry.maxOutputTokens) || entry.maxOutputTokens < 1)) ||
        (["supportsStreaming", "supportsStructuredOutput", "supportsImages", "supportsFast"] as const).some((key) =>
          entry[key] !== undefined && typeof entry[key] !== "boolean") ||
        (entry.efforts !== undefined && (!Array.isArray(entry.efforts) || entry.efforts.some((effort) =>
          !REASONING_EFFORTS.includes(effort as typeof REASONING_EFFORTS[number])))) ||
        (entry.metadata !== undefined && (!isRecord(entry.metadata) || Object.keys(entry.metadata).some((key) => key !== "hidden" && key !== "visibility") ||
          (entry.metadata.hidden !== undefined && typeof entry.metadata.hidden !== "boolean") ||
          (entry.metadata.visibility !== undefined && entry.metadata.visibility !== "list" && entry.metadata.visibility !== "hide")))) {
      throw new Error("Invalid Agent custom model.");
    }
    const key = modelKey(entry.provider, entry.id);
    if (customKeys.has(key)) throw new Error("Duplicate Agent custom model.");
    customKeys.add(key);
    return structuredClone(entry) as unknown as ModelInfo;
  });
  return { overrides, custom };
}

function parseApprovalTargets(value: unknown): ApprovalTarget[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => !isRecord(item) ||
      (item.source !== "native" && item.source !== "windline") || typeof item.provider !== "string" || !item.provider.trim() ||
      typeof item.tool !== "string" || !item.tool.trim())) {
    throw new Error("Invalid Agent automatic approval rules.");
  }
  return structuredClone(value) as ApprovalTarget[];
}

function parseQueueMode(value: unknown): "queue" | "interrupt" {
  if (value === undefined || value === "queue") return "queue";
  if (value === "interrupt") return value;
  throw new Error("Invalid Agent queue mode.");
}

type PrecomputedConfigSets = {
  hiddenModels: ReadonlySet<string>;
  hiddenTools: ReadonlySet<string>;
  exposedTools?: ReadonlySet<string>;
};

const parsedConfigCache = new WeakMap<ConfigRecord, AgentConfigValues>();
const configSetsCache = new WeakMap<AgentConfigValues, PrecomputedConfigSets>();

function getConfigSets(values: AgentConfigValues): PrecomputedConfigSets {
  let sets = configSetsCache.get(values);
  if (!sets) {
    sets = {
      hiddenModels: new Set(values.hiddenModels),
      hiddenTools: new Set(values.hiddenTools),
      ...(values.exposedTools === undefined ? {} : { exposedTools: new Set(values.exposedTools) }),
    };
    configSetsCache.set(values, sets);
  }
  return sets;
}

function parseAgentConfig(values: ConfigRecord): AgentConfigValues {
  const { defaultApprovalMode = "manual" } = values;
  if (!isApprovalMode(defaultApprovalMode)) throw new Error("Invalid Agent default approval mode.");
  const timeout = values.interactionTimeoutMs ?? DEFAULT_INTERACTION_TIMEOUT_MS;
  const threshold = values.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD;
  const utilityModelEnabled = values.utilityModelEnabled ?? false;
  if (typeof utilityModelEnabled !== "boolean") throw new Error("Invalid Agent utility model setting.");
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_INTERACTION_TIMEOUT_MS) {
    throw new Error("Invalid Agent interaction timeout.");
  }
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new Error("Invalid Agent compaction threshold.");
  }
  if (values.allowUnmediatedNativeTools !== undefined && typeof values.allowUnmediatedNativeTools !== "boolean") {
    throw new Error("Invalid Agent native tool setting.");
  }
  const defaultModel = parseModelRef(values.defaultModel, "default model");
  const utilityModel = parseModelRef(values.utilityModel, "utility model");
  const summarizerModel = parseModelRef(values.summarizerModel, "summarizer model");
  const hiddenModels = parseStringList(values.hiddenModels, "hidden model list");
  const hiddenTools = parseStringList(values.hiddenTools, "hidden tool list");
  const exposedTools = values.exposedTools === undefined ? undefined : parseStringList(values.exposedTools, "exposed tool list");
  const parsed: AgentConfigValues = {
    ...(defaultModel ? { defaultModel } : {}),
    ...(utilityModel ? { utilityModel } : {}),
    utilityModelEnabled,
    ...(summarizerModel ? { summarizerModel } : {}),
    modelCatalog: parseModelCatalog(values.modelCatalog),
    hiddenModels,
    hiddenTools,
    ...(exposedTools === undefined ? {} : { exposedTools }),
    defaultApprovalMode,
    autoApproveTools: parseApprovalTargets(values.autoApproveTools),
    allowUnmediatedNativeTools: values.allowUnmediatedNativeTools === true,
    queueMode: parseQueueMode(values.queueMode),
    interactionTimeoutMs: timeout,
    compactionThreshold: threshold,
    discovery: parseDiscoverySettings(values.discovery),
  };
  configSetsCache.set(parsed, {
    hiddenModels: new Set(hiddenModels),
    hiddenTools: new Set(hiddenTools),
    ...(exposedTools === undefined ? {} : { exposedTools: new Set(exposedTools) }),
  });
  return parsed;
}

export function readAgentConfig(values: ConfigRecord): AgentConfigValues {
  const cached = parsedConfigCache.get(values);
  if (cached) return cached;
  const parsed = parseAgentConfig(values);
  parsedConfigCache.set(values, parsed);
  return parsed;
}

export function validateAgentConfig(values: ConfigRecord): void {
  parseAgentConfig(values);
}

export class AgentRuntimeConfig {
  constructor(private readonly context: PluginContext) {}

  current(values: ConfigRecord = this.context.config.get()): AgentConfigValues {
    return readAgentConfig(values);
  }

  isModelHidden(provider: string, model: string, values = this.current()): boolean {
    return getConfigSets(values).hiddenModels.has(modelKey(provider, model));
  }

  isToolExposed(provider: string, name: string, values = this.current()): boolean {
    const sets = getConfigSets(values);
    const key = modelKey(provider, name);
    const exposed = sets.exposedTools;
    const allowed = exposed === undefined || exposed.has(name) || exposed.has(key) ||
      exposed.has(`${provider}_${name}`);
    return allowed && !sets.hiddenTools.has(key);
  }

  autoApproveTools(values = this.current()): ApprovalTarget[] {
    return values.autoApproveTools.filter((rule) => typeof rule.tool === "string");
  }
}

function permissionAllowed(context: PluginContext, permission: string, userId: string): boolean {
  return context.permissions.check({ permission, userId }).allowed;
}

function modelReadAllowed(context: PluginContext, userId: string): boolean {
  const principal = `plugin:${context.name}`;
  const userAllowed = permissionAllowed(context, inferencePermissions.modelsRead, userId) ||
    permissionAllowed(context, "agent.sessions.create", userId);
  const serviceAllowed = context.permissions.check({ permission: inferencePermissions.modelsRead, principal }).allowed ||
    context.permissions.check({ permission: "agent.sessions.create", principal }).allowed;
  return userAllowed && serviceAllowed;
}

function modelRunAllowed(context: PluginContext, provider: string, userId: string): boolean {
  const providerPermission = inferencePermissions.providerRun(provider);
  const principal = `plugin:${context.name}`;
  return permissionAllowed(context, inferencePermissions.run, userId) && permissionAllowed(context, providerPermission, userId) &&
    context.permissions.check({ permission: inferencePermissions.run, principal }).allowed &&
    context.permissions.check({ permission: providerPermission, principal }).allowed;
}

function safeConfiguredModels(values: ConfigRecord): ModelInfo[] {
  if (!isRecord(values.modelCatalog) || !Array.isArray(values.modelCatalog.custom)) return [];
  return values.modelCatalog.custom.filter((model): model is ModelInfo => isRecord(model) &&
    typeof model.provider === "string" && typeof model.id === "string" && typeof model.label === "string" &&
    typeof model.supportsTools === "boolean") as ModelInfo[];
}

function safeConfiguredStringList(values: ConfigRecord, key: string): string[] {
  const value = values[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function hiddenCatalogKeys(values: ConfigRecord): Set<string> {
  const hidden = new Set<string>();
  if (isRecord(values.modelCatalog) && Array.isArray(values.modelCatalog.overrides)) {
    for (const override of values.modelCatalog.overrides) {
      if (isRecord(override) && typeof override.provider === "string" && typeof override.id === "string" && override.show === false) {
        hidden.add(modelKey(override.provider, override.id));
      }
    }
  }
  return hidden;
}

function visibleByMetadata(model: ModelInfo): boolean {
  return model.metadata?.hidden !== true && (model.metadata?.visibility === undefined || model.metadata.visibility === "list");
}

async function describeModels(
  context: PluginContext,
  values: ConfigRecord,
  userId: string,
): Promise<{ modelRefs: ConfigOption[]; modelKeys: ConfigOption[] }> {
  if (!modelReadAllowed(context, userId)) return { modelRefs: [], modelKeys: [] };
  const byKey = new Map<string, ModelInfo>();
  const providers = context.scopes.providers("inference@1");
  const catalogHidden = hiddenCatalogKeys(values);
  const runAllowedByProvider = new Map<string, boolean>();
  const isRunAllowed = (provider: string): boolean => {
    let allowed = runAllowedByProvider.get(provider);
    if (allowed === undefined) {
      allowed = modelRunAllowed(context, provider, userId);
      runAllowedByProvider.set(provider, allowed);
    }
    return allowed;
  };
  await Promise.all(providers.map(async (provider) => {
    if (!isRunAllowed(provider)) return;
    try {
      const result = await context.scopes.call("inference@1", provider, "listModels");
      if (!Array.isArray(result)) return;
      for (const item of result) {
        if (!isRecord(item) || typeof item.id !== "string" || !item.id.trim() ||
            typeof item.label !== "string" || !item.label.trim()) continue;
        const key = modelKey(provider, item.id);
        if (!catalogHidden.has(key)) byKey.set(key, { ...item, provider } as unknown as ModelInfo);
      }
    } catch {
      // One unavailable inference provider must not hide choices from the others.
    }
  }));
  const installed = new Set(providers);
  for (const custom of safeConfiguredModels(values)) {
    if (installed.has(custom.provider) && isRunAllowed(custom.provider)) {
      byKey.set(modelKey(custom.provider, custom.id), custom);
    }
  }
  if (isRecord(values.modelCatalog) && Array.isArray(values.modelCatalog.overrides)) {
    for (const override of values.modelCatalog.overrides) {
      if (!isRecord(override) || typeof override.provider !== "string" || typeof override.id !== "string") continue;
      const key = modelKey(override.provider, override.id);
      const model = byKey.get(key);
      if (!model) continue;
      if (override.show === false) byKey.delete(key);
      else if (Array.isArray(override.efforts)) byKey.set(key, { ...model, efforts: override.efforts as ModelInfo["efforts"] });
    }
  }
  const hidden = new Set(safeConfiguredStringList(values, "hiddenModels"));
  const visible = [...byKey.values()].sort((a, b) => modelKey(a.provider, a.id).localeCompare(modelKey(b.provider, b.id)));
  const selectedModels = new Set(["defaultModel", "utilityModel", "summarizerModel"].flatMap((key) => {
    const value = values[key];
    return isRecord(value) && typeof value.provider === "string" && typeof value.model === "string"
      ? [modelKey(value.provider, value.model)]
      : [];
  }));
  const modelRefs: ConfigOption[] = [];
  for (const model of visible) {
    const key = modelKey(model.provider, model.id);
    if ((!visibleByMetadata(model) || hidden.has(key)) && !selectedModels.has(key)) continue;
    modelRefs.push({
      value: { provider: model.provider, model: model.id },
      label: model.label,
      efforts: REASONING_EFFORTS.filter(effort => Array.isArray(model.efforts) && model.efforts.includes(effort)),
      supportsFast: model.supportsFast === true,
    });
  }
  const modelKeys = visible.map((model): ConfigOption => {
    const key = modelKey(model.provider, model.id);
    return {
      value: key,
      provider: model.provider,
      label: model.label,
      ...(!visibleByMetadata(model) ? { disabled: true, description: "The provider hides this model from pickers." } : {}),
    };
  });
  return { modelRefs, modelKeys };
}

function userCanUseTool(context: PluginContext, tool: ToolSpec, userId: string): boolean {
  if (!tool.permission) return true;
  return permissionAllowed(context, tool.permission, userId) &&
    context.permissions.check({ permission: tool.permission, principal: `plugin:${context.name}` }).allowed;
}

async function describeTools(context: PluginContext, values: ConfigRecord, userId: string): Promise<ConfigOption[]> {
  const tools = new Map<string, ConfigOption>();
  const exposedSet = values.exposedTools === undefined
    ? undefined
    : new Set(safeConfiguredStringList(values, "exposedTools"));
  await Promise.all(context.scopes.providers("tools@1").map(async (provider) => {
    try {
      const result = await context.scopes.call("tools@1", provider, "listTools");
      if (!Array.isArray(result)) return;
      for (const tool of result) {
        if (!isRecord(tool) || typeof tool.name !== "string" || !tool.name.trim()) continue;
        const value = modelKey(provider, tool.name);
        if (exposedSet !== undefined && !exposedSet.has(tool.name) && !exposedSet.has(value) &&
            !exposedSet.has(`${provider}_${tool.name}`)) continue;
        if (!userCanUseTool(context, tool as unknown as ToolSpec, userId)) continue;
        tools.set(value, { value, provider, label: tool.name });
      }
    } catch {
      // A tool provider may be temporarily unavailable while other choices remain usable.
    }
  }));
  return [...tools.values()].sort((a, b) => String(a.value).localeCompare(String(b.value)));
}

export async function describeAgentConfig(
  context: PluginContext,
  query: { values: ConfigRecord; userId: string },
): Promise<ConfigDetails> {
  const [models, tools] = await Promise.all([
    describeModels(context, query.values, query.userId),
    describeTools(context, query.values, query.userId),
  ]);
  return {
    options: {
      modelRefs: models.modelRefs,
      modelKeys: models.modelKeys,
      toolNames: tools,
    },
  };
}

export function createAgentConfigExtension(getContext: () => PluginContext | undefined): ConfigExtension {
  return {
    validate: validateAgentConfig,
    async describe(query) {
      const context = getContext();
      return context ? describeAgentConfig(context, query) : {};
    },
  };
}
