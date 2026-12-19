import {
  createSettingsProvider,
  inferencePermissions,
} from "@windline/sdk";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalTarget } from "./approvals.js";
import { customModelInput, modelKey, REASONING_EFFORTS, validCustomModels } from "./model-settings.js";
import type {
  ModelInfo,
  ModelRef,
  Option,
  PluginContext,
  SettingValue,
  SettingsIssue,
  SettingsItem,
  SettingsPatch,
  SettingsScopeProvider,
} from "@windline/sdk";

const DEFAULT_INTERACTION_TIMEOUT_MS = 5 * 60_000;
const MAX_INTERACTION_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_COMPACTION_THRESHOLD = 0.8;
const DEFAULT_DISCOVERY_SETTINGS = {
  enabled: true,
  defaultLimit: 8,
  maxLimit: 20,
  maxResultTokens: 4_096,
  alwaysExpose: [],
  alwaysDefer: [],
} satisfies DiscoverySettings;
const MAX_DISCOVERY_LIMIT = 20;
const MAX_DISCOVERY_RESULT_TOKENS = 16_384;
const MAX_DISCOVERY_PATTERNS = 20;
const MAX_DISCOVERY_PATTERN_LENGTH = 128;
const MAX_DISCOVERY_PATTERN_TEXT_LENGTH = MAX_DISCOVERY_PATTERNS * (MAX_DISCOVERY_PATTERN_LENGTH + 1);
const DISCOVERY_PATTERN = /^[^/\s*]+(?:\/(?:[^/\s*]+|\*))?$/;
const MAX_SETTINGS_BYTES = 512 * 1024;

export type DiscoverySettings = {
  enabled: boolean;
  defaultLimit: number;
  maxLimit: number;
  maxResultTokens: number;
  alwaysExpose: string[];
  alwaysDefer: string[];
};

const modelInputs = {
  defaultModel: {
    label: "Default model",
    description: "Used for new turns when a session or project has no model override.",
  },
  utilityModel: {
    label: "Utility model",
    description: "Choose a model for automatic chat titles. Leave unset to skip title generation.",
  },
  summarizerModel: {
    label: "Summarizer model",
    description: "Use this model to summarize older messages. When unset, Agent uses the session model.",
  },
};
const modelInputIds = Object.keys(modelInputs) as Array<keyof typeof modelInputs>;

export type AgentSettingValues = {
  defaultModel?: ModelRef;
  utilityModel?: ModelRef;
  utilityModelEnabled: boolean;
  summarizerModel?: ModelRef;
  queueMode: "queue" | "interrupt";
  interactionTimeoutMs: number;
  compactionThreshold: number;
  discovery: DiscoverySettings;
};

type RuntimeOverrides = Partial<AgentSettingValues> & {
  customModels?: ModelInfo[];
  hiddenModels?: string[];
  hiddenTools?: string[];
  autoApproveTools?: string[];
};
type ModelCatalogConfig = {
  overrides?: Array<{ provider: string; id: string; show?: boolean; efforts?: ModelInfo["efforts"] }>;
  custom?: ModelInfo[];
};

type ProviderModels = {
  provider: string;
  models: ModelInfo[];
  available: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseModelRef(value: unknown): ModelRef | undefined {
  if (!isRecord(value) || typeof value.provider !== "string" || !value.provider.trim() ||
      typeof value.model !== "string" || !value.model.trim()) return undefined;
  if (value.effort !== undefined && !REASONING_EFFORTS.includes(value.effort as typeof REASONING_EFFORTS[number])) return undefined;
  if (value.fast !== undefined && typeof value.fast !== "boolean") return undefined;
  return {
    provider: value.provider,
    model: value.model,
    ...(value.effort === undefined ? {} : { effort: value.effort as ModelRef["effort"] }),
    ...(value.fast === undefined ? {} : { fast: value.fast }),
  };
}

function parseDiscoverySettings(value: unknown, allowPartial = false): DiscoverySettings | undefined {
  if (!isRecord(value)) return undefined;
  const fields = ["enabled", "defaultLimit", "maxLimit", "maxResultTokens", "alwaysExpose", "alwaysDefer"] as const;
  if (Object.keys(value).some((key) => !fields.includes(key as typeof fields[number]))) return undefined;
  if (!allowPartial && fields.some((key) => !Object.hasOwn(value, key))) return undefined;

  const enabled = Object.hasOwn(value, "enabled") ? value.enabled : DEFAULT_DISCOVERY_SETTINGS.enabled;
  const defaultLimit = Object.hasOwn(value, "defaultLimit") ? value.defaultLimit : DEFAULT_DISCOVERY_SETTINGS.defaultLimit;
  const maxLimit = Object.hasOwn(value, "maxLimit") ? value.maxLimit : DEFAULT_DISCOVERY_SETTINGS.maxLimit;
  const maxResultTokens = Object.hasOwn(value, "maxResultTokens") ? value.maxResultTokens : DEFAULT_DISCOVERY_SETTINGS.maxResultTokens;
  const alwaysExpose = Object.hasOwn(value, "alwaysExpose") ? value.alwaysExpose : DEFAULT_DISCOVERY_SETTINGS.alwaysExpose;
  const alwaysDefer = Object.hasOwn(value, "alwaysDefer") ? value.alwaysDefer : DEFAULT_DISCOVERY_SETTINGS.alwaysDefer;

  if (typeof enabled !== "boolean" || typeof defaultLimit !== "number" || !Number.isSafeInteger(defaultLimit)
      || defaultLimit < 1 || defaultLimit > MAX_DISCOVERY_LIMIT
      || typeof maxLimit !== "number" || !Number.isSafeInteger(maxLimit) || maxLimit < 1 || maxLimit > MAX_DISCOVERY_LIMIT
      || typeof maxResultTokens !== "number" || !Number.isSafeInteger(maxResultTokens)
      || maxResultTokens < 1 || maxResultTokens > MAX_DISCOVERY_RESULT_TOKENS) return undefined;
  const parsePatterns = (patterns: unknown): string[] | undefined => {
    if (!Array.isArray(patterns) || patterns.length > MAX_DISCOVERY_PATTERNS) return undefined;
    if (patterns.some((pattern) => typeof pattern !== "string" || pattern.length < 1
        || pattern.length > MAX_DISCOVERY_PATTERN_LENGTH || Buffer.byteLength(pattern, "utf8") > MAX_DISCOVERY_PATTERN_LENGTH * 4
        || !DISCOVERY_PATTERN.test(pattern))) return undefined;
    const strings = patterns as string[];
    return new Set(strings).size === strings.length ? [...strings] : undefined;
  };
  const expose = parsePatterns(alwaysExpose);
  const defer = parsePatterns(alwaysDefer);
  if (!expose || !defer) return undefined;
  return { enabled, defaultLimit: Math.min(defaultLimit, maxLimit), maxLimit, maxResultTokens, alwaysExpose: expose, alwaysDefer: defer };
}

function configuredDiscoverySettings(value: unknown): DiscoverySettings {
  if (value === undefined) return { ...DEFAULT_DISCOVERY_SETTINGS, alwaysExpose: [], alwaysDefer: [] };
  const parsed = parseDiscoverySettings(value, true);
  if (!parsed) throw new Error("Invalid Agent discovery config.");
  return parsed;
}

function parseDiscoverySettingsInput(value: unknown): DiscoverySettings | undefined {
  if (!isRecord(value)) return undefined;
  const toPatterns = (patterns: unknown): unknown => {
    if (typeof patterns !== "string") return patterns;
    if (patterns.length > MAX_DISCOVERY_PATTERN_TEXT_LENGTH) return undefined;
    return patterns.split(/\r?\n/).map((pattern) => pattern.trim()).filter(Boolean);
  };
  return parseDiscoverySettings({
    ...value,
    alwaysExpose: toPatterns(value.alwaysExpose),
    alwaysDefer: toPatterns(value.alwaysDefer),
  });
}

function discoverySettingsInputValue(value: DiscoverySettings): SettingValue {
  return {
    ...value,
    alwaysExpose: value.alwaysExpose.join("\n"),
    alwaysDefer: value.alwaysDefer.join("\n"),
  };
}

function cloneDiscoverySettings(value: DiscoverySettings): DiscoverySettings {
  return { ...value, alwaysExpose: [...value.alwaysExpose], alwaysDefer: [...value.alwaysDefer] };
}

function modelCatalog(context: PluginContext): ModelCatalogConfig {
  const value = context.config.modelCatalog;
  if (!isRecord(value)) return {};
  return {
    ...(Array.isArray(value.overrides) ? { overrides: value.overrides as ModelCatalogConfig["overrides"] } : {}),
    ...(Array.isArray(value.custom) ? { custom: value.custom as ModelInfo[] } : {}),
  };
}

function approvalKey(rule: ApprovalTarget): string {
  return JSON.stringify([rule.source, rule.provider, rule.tool]);
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && item.length > 0)
    && new Set(value).size === value.length;
}

export class AgentSettings {
  private readonly context: PluginContext;
  private readonly startup: AgentSettingValues;
  private readonly overrides: RuntimeOverrides = {};
  private readonly provider: ReturnType<typeof createSettingsProvider>;
  private readonly providerPrincipal: string;
  private readonly settingsFile: string;

  private constructor(context: PluginContext) {
    this.context = context;
    this.providerPrincipal = `plugin:${context.name}`;
    this.settingsFile = join(context.dataDir, "settings.json");
    const configuredModel = parseModelRef(context.config.defaultModel);
    const configuredTimeout = context.config.interactionTimeoutMs;
    const configuredThreshold = context.config.compactionThreshold;
    const configuredDiscovery = configuredDiscoverySettings(context.config.discovery);
    this.startup = {
      utilityModel: parseModelRef(context.config.utilityModel),
      utilityModelEnabled: context.config.utilityModelEnabled === true,
      summarizerModel: parseModelRef(context.config.summarizerModel),
      ...(configuredModel ? { defaultModel: configuredModel } : {}),
      queueMode: context.config.queueMode === "interrupt" ? "interrupt" : "queue",
      interactionTimeoutMs: typeof configuredTimeout === "number" && Number.isSafeInteger(configuredTimeout)
        && configuredTimeout >= 1 && configuredTimeout <= MAX_INTERACTION_TIMEOUT_MS
        ? configuredTimeout
        : DEFAULT_INTERACTION_TIMEOUT_MS,
      compactionThreshold: typeof configuredThreshold === "number" && Number.isFinite(configuredThreshold)
        && configuredThreshold > 0 && configuredThreshold <= 1
        ? configuredThreshold
        : DEFAULT_COMPACTION_THRESHOLD,
      discovery: configuredDiscovery,
    };
    this.provider = createSettingsProvider(context, {
      title: "Windline Agent",
      items: (draft) => this.items(draft),
      commit: (patch) => this.commit(patch),
      validate: (patch) => this.validate(patch),
    });
  }

  static async open(context: PluginContext): Promise<AgentSettings> {
    const settings = new AgentSettings(context);
    Object.assign(settings.overrides, await settings.readOverrides());
    return settings;
  }

  current(): AgentSettingValues {
    return {
      utilityModel: this.overrides.utilityModel ?? this.startup.utilityModel,
      utilityModelEnabled: this.overrides.utilityModelEnabled ?? this.startup.utilityModelEnabled,
      summarizerModel: this.overrides.summarizerModel ?? this.startup.summarizerModel,
      defaultModel: this.overrides.defaultModel ?? this.startup.defaultModel,
      queueMode: this.overrides.queueMode ?? this.startup.queueMode,
      interactionTimeoutMs: this.overrides.interactionTimeoutMs ?? this.startup.interactionTimeoutMs,
      compactionThreshold: this.overrides.compactionThreshold ?? this.startup.compactionThreshold,
      discovery: cloneDiscoverySettings(this.overrides.discovery ?? this.startup.discovery),
    };
  }

  scope(): SettingsScopeProvider {
    return this.provider.scope;
  }

  dispose(): void {
    this.provider.dispose();
  }

  async changed(): Promise<void> {
    await this.provider.changed();
  }

  private async canReadModels(): Promise<boolean> {
    const models = this.context.permissions.check({
      permission: inferencePermissions.modelsRead,
      principal: this.providerPrincipal,
    });
    const create = this.context.permissions.check({
      permission: "agent.sessions.create",
      principal: this.providerPrincipal,
    });
    return models.allowed || create.allowed;
  }

  private canRunModel(provider: string): boolean {
    return this.context.permissions.check({
      permission: inferencePermissions.run,
      principal: this.providerPrincipal,
    }).allowed && this.context.permissions.check({
      permission: inferencePermissions.providerRun(provider),
      principal: this.providerPrincipal,
    }).allowed;
  }

  private async listModels(): Promise<ProviderModels[]> {
    if (!await this.canReadModels()) return [];
    const providers = this.context.scopes.providers("inference@1");
    return Promise.all(providers.map(async (provider) => {
      try {
        const result = await this.context.scopes.call("inference@1", provider, "listModels") as ModelInfo[];
        const models = Array.isArray(result)
          ? result.flatMap((item) => isRecord(item) && typeof item.id === "string" && typeof item.label === "string"
            ? [{ ...item, provider } as ModelInfo]
            : [])
          : [];
        return { provider, models, available: true };
      } catch {
        return { provider, models: [], available: false };
      }
    }));
  }

  customModels(draft: SettingsPatch = {}): ModelInfo[] {
    if (!Object.hasOwn(draft, "customModels")) return this.overrides.customModels ?? [];
    return validCustomModels(draft.customModels) ? draft.customModels : [];
  }

  isModelHidden(provider: string, model: string): boolean {
    return this.overrides.hiddenModels?.includes(modelKey(provider, model)) ?? false;
  }

  private async modelCatalogItems(draft: SettingsPatch): Promise<{ models: ModelInfo[]; providers: ProviderModels[] }> {
    const providers = await this.listModels();
    const knownProviders = new Set(this.context.scopes.providers("inference@1"));
    const byKey = new Map<string, ModelInfo>();
    for (const result of providers) {
      for (const model of result.models) {
        if (this.canRunModel(model.provider)) byKey.set(modelKey(model.provider, model.id), model);
      }
    }
    const catalog = modelCatalog(this.context);
    for (const model of this.customModels(draft)) {
      const key = modelKey(model.provider, model.id);
      if (!byKey.has(key) && knownProviders.has(model.provider) && this.canRunModel(model.provider)) byKey.set(key, model);
    }
    for (const model of catalog.custom ?? []) {
      if (knownProviders.has(model.provider) && this.canRunModel(model.provider)) {
        byKey.set(modelKey(model.provider, model.id), model);
      }
    }
    for (const override of catalog.overrides ?? []) {
      const key = modelKey(override.provider, override.id);
      if (override.show === false) {
        byKey.delete(key);
        continue;
      }
      const model = byKey.get(key);
      if (model && override.efforts) byKey.set(key, { ...model, efforts: override.efforts });
    }
    return {
      models: [...byKey.values()].sort((left, right) => modelKey(left.provider, left.id).localeCompare(modelKey(right.provider, right.id))),
      providers,
    };
  }

  private modelInput(
    id: keyof typeof modelInputs, draft: SettingsPatch, catalog: ModelInfo[], providers: ProviderModels[], modelAccess: boolean,
  ): SettingsItem {
    const override = Object.hasOwn(draft, id) ? draft[id] : this.overrides[id];
    const selected = (override ?? this.startup[id]) as Partial<ModelRef> | undefined;
    // Retain a configured model even if its provider later hides it from pickers.
    const models = catalog.filter(({ provider, id, metadata }) =>
      (selected?.provider === provider && selected.model === id) ||
      (metadata?.hidden !== true && (metadata?.visibility === undefined || metadata.visibility === "list")));
    const modelProviders = [...new Set(models.map(({ provider }) => provider))];
    if (selected?.provider && !modelProviders.includes(selected.provider)) modelProviders.push(selected.provider);
    modelProviders.sort();

    const providerOptions = modelProviders.map((provider) => ({
      value: provider,
      label: provider,
      ...(!models.some((item) => item.provider === provider) ? {
        disabled: true,
        disabledReason: providers.some((entry) => entry.provider === provider)
          ? "The provider did not expose models to the Agent plugin."
          : "The configured provider is not currently available.",
      } : {}),
    }));
    const providerModels = selected?.provider ? models.filter((item) => item.provider === selected.provider) : [];
    const selectedModelIsAvailable = providerModels.some(({ id }) => id === selected?.model);
    const modelOptions: Option[] = providerModels.map((model) => ({ value: model.id, label: model.label }));
    if (selected?.model && !selectedModelIsAvailable) {
      modelOptions.push({
        value: selected.model,
        label: selected.model,
        disabled: true,
        disabledReason: "The configured model is not currently available to the Agent plugin.",
      });
    }
    const defaultModel = this.startup[id] as unknown as SettingValue | undefined;
    const modelValue = this.overrides[id] as unknown as SettingValue | undefined;
    return {
      kind: "input", id,
      ...modelInputs[id],
      mode: "configured",
      type: "object",
      ...(!modelAccess ? {
        disabled: true,
        disabledReason: "Grant the Agent plugin inference.models.read or agent.sessions.create access to choose a model.",
      } : {}),
      fields: [
        { id: "provider", label: "Provider", type: "select", required: true, options: providerOptions },
        // Let the user choose a provider first. Provider changes are staged as an
        // incomplete composite value and validate() blocks Save until a model is chosen.
        { id: "model", label: "Model", type: "select", options: modelOptions },
        { id: "effort", label: "Reasoning effort", type: "select", options: REASONING_EFFORTS.map((effort) => ({ value: effort, label: effort })) },
        { id: "fast", label: "Fast mode", type: "boolean" },
      ],
      ...(modelValue === undefined ? {} : { value: modelValue }),
      ...(defaultModel === undefined ? {} : { default: defaultModel }),
    };
  }

  private allowedByConfig(provider: string, name: string): boolean {
    const configured = this.context.config.exposedTools;
    if (configured === undefined) return true;
    if (!Array.isArray(configured) || configured.some(value => typeof value !== "string")) {
      throw new TypeError("exposedTools config must be an array of tool names.");
    }
    return configured.includes(name) || configured.includes(`${provider}/${name}`) || configured.includes(`${provider}_${name}`);
  }

  isToolExposed(provider: string, name: string): boolean {
    return this.allowedByConfig(provider, name) && !this.overrides.hiddenTools?.includes(`${provider}/${name}`);
  }

  private configuredApprovals(): ApprovalTarget[] {
    const rules = this.context.config.autoApproveTools;
    return Array.isArray(rules) ? rules.filter(rule => rule && typeof rule.tool === "string") : [];
  }

  autoApproveTools(): ApprovalTarget[] {
    const selected = this.overrides.autoApproveTools;
    return this.configuredApprovals().filter(rule => !selected || selected.includes(approvalKey(rule)));
  }

  private async toolInputs(): Promise<SettingsItem[]> {
    const lists = await Promise.all(this.context.scopes.providers("tools@1").map(async provider => {
      try {
        const tools = await this.context.scopes.call("tools@1", provider, "listTools");
        if (!Array.isArray(tools)) return [];
        return tools.flatMap(tool => typeof tool?.name === "string" && this.allowedByConfig(provider, tool.name)
          ? [`${provider}/${tool.name}`] : []);
      } catch {
        // An unavailable provider must not prevent editing the other settings.
        return [];
      }
    }));
    const tools = [...new Set([...lists.flat(), ...(this.overrides.hiddenTools ?? [])])].sort();
    const rules = this.configuredApprovals().map(rule => ({
      value: approvalKey(rule), label: `${rule.provider}/${rule.tool} (${rule.source})`,
    }));
    return [
      {
        kind: "input", id: "hiddenTools", label: "Hide Windline tools", type: "multiselect", mode: "configured",
        description: "Exclude selected tools from discovery and direct calls. Startup exclusions still apply.",
        options: tools.map(value => ({ value, label: value })), default: [],
        ...(this.overrides.hiddenTools ? { value: this.overrides.hiddenTools } : {}),
        ...(!tools.length ? { disabled: true, disabledReason: "No Windline tools are available." } : {}),
      },
      {
        kind: "input", id: "autoApproveTools", label: "Approve automatically in Auto mode", type: "multiselect", mode: "configured",
        description: "Selected operations are approved for all arguments in trusted owner runs. Other operations prompt for approval.",
        options: rules, default: rules.map(rule => rule.value),
        ...(this.overrides.autoApproveTools ? { value: this.autoApproveTools().map(approvalKey) } : {}),
        ...(!rules.length ? { disabled: true, disabledReason: "The operator has not enabled any operations in autoApproveTools." } : {}),
      },
    ];
  }

  private async items(draft: SettingsPatch): Promise<SettingsItem[]> {
    const { models: catalog, providers } = await this.modelCatalogItems(draft);
    const modelAccess = await this.canReadModels();
    const hidden = Object.hasOwn(draft, "hiddenModels") ? draft.hiddenModels : this.overrides.hiddenModels;
    const hiddenKeys = new Set(Array.isArray(hidden) ? hidden : []);
    const visible = catalog.map(model => hiddenKeys.has(modelKey(model.provider, model.id))
      ? { ...model, metadata: { ...model.metadata, hidden: true } } : model);
    const choices = catalog.filter(({ metadata }) => metadata?.hidden !== true &&
      (metadata?.visibility === undefined || metadata.visibility === "list")).map(({ provider, id }) => modelKey(provider, id));
    const runnable = providers.map(p => p.provider).filter(provider => this.canRunModel(provider));
    const customProviders = [...new Set([...runnable, ...this.customModels().map(model => model.provider)])];
    const queueMode = this.overrides.queueMode;
    const interactionTimeoutMs = this.overrides.interactionTimeoutMs;
    const compactionThreshold = this.overrides.compactionThreshold;
    const contextProvider = this.context.scopes.providers("context@1")[0];
    const discovery = this.overrides.discovery === undefined ? undefined : discoverySettingsInputValue(this.overrides.discovery);
    const discoveryDefault = discoverySettingsInputValue(this.startup.discovery);

    return [
      {
        kind: "group", id: "requests", label: "Requests", items: [
          this.modelInput("defaultModel", draft, visible, providers, modelAccess),
          this.modelInput("utilityModel", draft, visible, providers, modelAccess),
          {
            kind: "input", id: "utilityModelEnabled", label: "Generate chat titles", type: "boolean", mode: "configured",
            description: "Send the first user message’s text to the utility model to name new chats.",
            ...(this.overrides.utilityModelEnabled === undefined ? {} : { value: this.overrides.utilityModelEnabled }),
            default: this.startup.utilityModelEnabled,
          },
          {
            kind: "input", id: "queueMode", label: "Queued messages", type: "select", mode: "live",
            description: "Choose whether a new message waits for the current turn or interrupts it.",
            ...(queueMode === undefined ? {} : { value: queueMode }),
            default: this.startup.queueMode,
            options: [
              { value: "queue", label: "Queue" },
              { value: "interrupt", label: "Interrupt" },
            ],
          },
          {
            kind: "input", id: "interactionTimeoutMs", label: "Interaction timeout", type: "duration", mode: "live",
            description: "How long Agent waits for an approval or other interaction response.",
            ...(interactionTimeoutMs === undefined ? {} : { value: interactionTimeoutMs }),
            default: this.startup.interactionTimeoutMs,
            minMs: 1,
            maxMs: MAX_INTERACTION_TIMEOUT_MS,
          },
        ],
      },
      {
        kind: "group", id: "catalog", label: "Model catalog", items: [
          {
            kind: "input", id: "hiddenModels", label: "Hide from model pickers", mode: "configured",
            description: "Existing sessions can still use hidden models.", type: "multiselect",
            options: [...new Set([...choices, ...(this.overrides.hiddenModels ?? [])])].sort().map(value => ({ value, label: value })),
            default: [], ...(this.overrides.hiddenModels ? { value: this.overrides.hiddenModels } : {}),
            ...(!modelAccess ? { disabled: true, disabledReason: "Agent cannot list models." } : {}),
          },
          customModelInput(modelAccess ? customProviders : [], this.overrides.customModels),
        ],
      },
      {
        kind: "group", id: "compaction", label: "Compaction", items: [
          this.modelInput("summarizerModel", draft, visible, providers, modelAccess),
          {
            kind: "input", id: "compactionThreshold", label: "Context window threshold", type: "number", mode: "live",
            description: "Fallback fraction of the model window for automatic compaction. Providers that compact their own history ignore this setting.",
            ...(contextProvider ? {
              disabled: true,
              disabledReason: `Set the active threshold in ${contextProvider}. Agent uses this fallback only without Context.`,
            } : {}),
            ...(compactionThreshold === undefined ? {} : { value: compactionThreshold }),
            default: this.startup.compactionThreshold,
            min: 0.01,
            max: 1,
            step: 0.01,
          },
        ],
      },
      {
        kind: "group", id: "tool-discovery-settings", label: "Tools and approvals", items: [
          ...await this.toolInputs(),
          {
            kind: "input", id: "discovery", label: "Tool discovery settings", type: "object", mode: "live",
            description: "Control which tools Agent discovers and how much discovery output it can return.",
            ...(discovery === undefined ? {} : { value: discovery }),
            default: discoveryDefault,
            fields: [
              { id: "enabled", label: "Enabled", type: "boolean", required: true },
              { id: "defaultLimit", label: "Default tool limit", type: "number", min: 1, max: MAX_DISCOVERY_LIMIT, step: 1, unit: "tools", required: true },
              { id: "maxLimit", label: "Maximum tool limit", type: "number", min: 1, max: MAX_DISCOVERY_LIMIT, step: 1, unit: "tools", required: true },
              { id: "maxResultTokens", label: "Maximum result tokens", type: "number", min: 1, max: MAX_DISCOVERY_RESULT_TOKENS, step: 1, unit: "tokens", required: true },
              {
                id: "alwaysExpose", label: "Always expose patterns", type: "multiline", maxLength: MAX_DISCOVERY_PATTERN_TEXT_LENGTH,
                description: "Enter one exact tool name or provider/tool pattern per line. Use provider/* for every tool from a provider.",
              },
              {
                id: "alwaysDefer", label: "Always defer patterns", type: "multiline", maxLength: MAX_DISCOVERY_PATTERN_TEXT_LENGTH,
                description: "Enter one exact tool name or provider/tool pattern per line. Use provider/* for every tool from a provider.",
              },
            ],
          },
        ],
      },
    ];
  }

  private async validate(patch: SettingsPatch): Promise<SettingsIssue[]> {
    const issues: SettingsIssue[] = [];
    if (patch.customModels !== undefined && !validCustomModels(patch.customModels)) {
      issues.push({ inputId: "customModels", message: "Enter a provider, unique model ID and display name for each model." });
    }
    for (const inputId of modelInputIds) {
      if (patch[inputId] === undefined) continue;
      const selected = parseModelRef(patch[inputId]);
      if (!selected) {
        issues.push({ inputId, message: "Choose a provider and model." });
      } else {
        const { models } = await this.modelCatalogItems(patch);
        const model = models.find(({ provider, id }) => provider === selected.provider && id === selected.model);
        if (!model || !this.canRunModel(selected.provider)) {
          issues.push({ inputId, message: "Choose a model available to the Agent plugin." });
        } else {
          if (selected.effort && model.efforts && !model.efforts.includes(selected.effort)) {
            issues.push({ inputId, path: "/effort", message: "This model does not support the selected reasoning effort." });
          }
          if (selected.fast === true && model.supportsFast === false) {
            issues.push({ inputId, path: "/fast", message: "This model does not support fast mode." });
          }
        }
      }
    }
    if (Object.hasOwn(patch, "discovery") && patch.discovery !== undefined && !parseDiscoverySettingsInput(patch.discovery)) {
      issues.push({ inputId: "discovery", message: "Enter valid tool discovery settings and patterns." });
    }
    return issues;
  }

  private async commit(patch: SettingsPatch): Promise<void> {
    const next: RuntimeOverrides = { ...this.overrides };
    for (const [key, value] of Object.entries(patch)) {
      if (key === "defaultModel" || key === "utilityModel" || key === "summarizerModel") {
        const model = parseModelRef(value);
        if (model) next[key] = model;
        else delete next[key];
      } else if (key === "utilityModelEnabled") {
        if (typeof value === "boolean") next.utilityModelEnabled = value;
        else delete next.utilityModelEnabled;
      } else if (key === "customModels") {
        if (value === undefined) delete next.customModels;
        else if (validCustomModels(value)) next.customModels = value;
        else throw new Error("Invalid custom models.");
      } else if (key === "hiddenModels" || key === "hiddenTools" || key === "autoApproveTools") {
        if (value === undefined) delete next[key];
        else if (stringList(value)) next[key] = value;
        else throw new Error("Invalid settings list.");
      } else if (key === "queueMode") {
        if (value === "queue" || value === "interrupt") next.queueMode = value;
        else delete next.queueMode;
      } else if (key === "interactionTimeoutMs") {
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_INTERACTION_TIMEOUT_MS) {
          next.interactionTimeoutMs = value;
        } else delete next.interactionTimeoutMs;
      } else if (key === "compactionThreshold") {
        if (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1) {
          next.compactionThreshold = value;
        } else delete next.compactionThreshold;
      } else if (key === "discovery") {
        if (value === undefined) delete next.discovery;
        else {
          const discovery = parseDiscoverySettingsInput(value);
          if (!discovery) throw new Error("Invalid Agent discovery settings.");
          next.discovery = discovery;
        }
      }
    }
    await this.writeOverrides(next);
    Object.assign(this.overrides, next);
    for (const key of Object.keys(this.overrides) as Array<keyof RuntimeOverrides>) {
      if (!Object.hasOwn(next, key)) delete this.overrides[key];
    }
  }

  private async readOverrides(): Promise<RuntimeOverrides> {
    let handle;
    try {
      handle = await open(this.settingsFile, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) throw new Error("Invalid Agent settings file.");
      const parsed: unknown = JSON.parse(await handle.readFile({ encoding: "utf8" }));
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.values)) throw new Error("Invalid Agent settings file.");
      const values = parsed.values;
      if (Object.keys(values).some((key) => ![...modelInputIds, "utilityModelEnabled", "customModels", "hiddenModels", "hiddenTools", "autoApproveTools", "queueMode", "interactionTimeoutMs", "compactionThreshold", "discovery"].includes(key))) {
        throw new Error("Invalid Agent settings file.");
      }
      const result: RuntimeOverrides = {};
      for (const key of modelInputIds) {
        if (!Object.hasOwn(values, key)) continue;
        const model = parseModelRef(values[key]);
        if (!model) throw new Error("Invalid Agent settings file.");
        result[key] = model;
      }
      if (Object.hasOwn(values, "utilityModelEnabled")) {
        if (typeof values.utilityModelEnabled !== "boolean") throw new Error("Invalid Agent settings file.");
        result.utilityModelEnabled = values.utilityModelEnabled;
      }
      if (values.customModels !== undefined) {
        if (!validCustomModels(values.customModels)) throw new Error("Invalid custom models.");
        result.customModels = values.customModels;
      }
      for (const key of ["hiddenModels", "hiddenTools", "autoApproveTools"] as const) {
        if (values[key] === undefined) continue;
        if (!stringList(values[key])) throw new Error("Invalid settings list.");
        result[key] = values[key];
      }
      if (Object.hasOwn(values, "queueMode")) {
        if (values.queueMode !== "queue" && values.queueMode !== "interrupt") throw new Error("Invalid Agent settings file.");
        result.queueMode = values.queueMode;
      }
      if (Object.hasOwn(values, "interactionTimeoutMs")) {
        if (typeof values.interactionTimeoutMs !== "number" || !Number.isSafeInteger(values.interactionTimeoutMs)
            || values.interactionTimeoutMs < 1 || values.interactionTimeoutMs > MAX_INTERACTION_TIMEOUT_MS) throw new Error("Invalid Agent settings file.");
        result.interactionTimeoutMs = values.interactionTimeoutMs;
      }
      if (Object.hasOwn(values, "compactionThreshold")) {
        if (typeof values.compactionThreshold !== "number" || !Number.isFinite(values.compactionThreshold)
            || values.compactionThreshold <= 0 || values.compactionThreshold > 1) throw new Error("Invalid Agent settings file.");
        result.compactionThreshold = values.compactionThreshold;
      }
      if (Object.hasOwn(values, "discovery")) {
        const discovery = parseDiscoverySettings(values.discovery);
        if (!discovery) throw new Error("Invalid Agent settings file.");
        result.discovery = discovery;
      }
      return result;
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return {};
      throw error;
    } finally { await handle?.close().catch(() => undefined); }
  }

  private async writeOverrides(values: RuntimeOverrides): Promise<void> {
    await mkdir(this.context.dataDir, { recursive: true, mode: 0o700 });
    await chmod(this.context.dataDir, 0o700);
    const temp = join(this.context.dataDir, `.settings-${crypto.randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(temp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      const contents = JSON.stringify({ version: 1, values });
      if (Buffer.byteLength(contents) > MAX_SETTINGS_BYTES) throw new Error("Agent settings exceed the size limit.");
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temp, this.settingsFile);
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  }
}
