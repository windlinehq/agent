import {
  createSettingsProvider,
  inferencePermissions,
} from "@windline/sdk";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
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
const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export type AgentSettingValues = {
  defaultModel?: ModelRef;
  queueMode: "queue" | "interrupt";
  interactionTimeoutMs: number;
  compactionThreshold: number;
};

type RuntimeOverrides = Partial<AgentSettingValues>;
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

function modelCatalog(context: PluginContext): ModelCatalogConfig {
  const value = context.config.modelCatalog;
  if (!isRecord(value)) return {};
  return {
    ...(Array.isArray(value.overrides) ? { overrides: value.overrides as ModelCatalogConfig["overrides"] } : {}),
    ...(Array.isArray(value.custom) ? { custom: value.custom as ModelInfo[] } : {}),
  };
}

function modelKey(provider: string, model: string): string {
  return `${provider}/${model}`;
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
    this.startup = {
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
      defaultModel: this.overrides.defaultModel ?? this.startup.defaultModel,
      queueMode: this.overrides.queueMode ?? this.startup.queueMode,
      interactionTimeoutMs: this.overrides.interactionTimeoutMs ?? this.startup.interactionTimeoutMs,
      compactionThreshold: this.overrides.compactionThreshold ?? this.startup.compactionThreshold,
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

  private async modelCatalogItems(): Promise<{ models: ModelInfo[]; providers: ProviderModels[] }> {
    const providers = await this.listModels();
    const knownProviders = new Set(this.context.scopes.providers("inference@1"));
    const byKey = new Map<string, ModelInfo>();
    for (const result of providers) {
      for (const model of result.models) {
        if (this.canRunModel(model.provider)) byKey.set(modelKey(model.provider, model.id), model);
      }
    }
    const catalog = modelCatalog(this.context);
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

  private configuredModelForOptions(draft: SettingsPatch): ModelRef | undefined {
    if (Object.hasOwn(draft, "defaultModel")) {
      if (draft.defaultModel === undefined) return this.startup.defaultModel;
      const value = draft.defaultModel;
      if (isRecord(value) && typeof value.provider === "string") {
        return {
          provider: value.provider,
          model: typeof value.model === "string" ? value.model : "",
          ...(REASONING_EFFORTS.includes(value.effort as typeof REASONING_EFFORTS[number]) ? { effort: value.effort as ModelRef["effort"] } : {}),
          ...(typeof value.fast === "boolean" ? { fast: value.fast } : {}),
        };
      }
      return this.startup.defaultModel;
    }
    return this.overrides.defaultModel ?? this.startup.defaultModel;
  }

  private async items(draft: SettingsPatch): Promise<SettingsItem[]> {
    const { models: catalog, providers } = await this.modelCatalogItems();
    const selected = this.configuredModelForOptions(draft);
    // Retain a configured model even if its provider later hides it from pickers.
    const models = catalog.filter(({ provider, id, metadata }) =>
      (selected?.provider === provider && selected.model === id) ||
      (metadata?.hidden !== true && (metadata?.visibility === undefined || metadata.visibility === "list")));
    const modelAccess = await this.canReadModels();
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
    const defaultModel = this.startup.defaultModel as unknown as SettingValue | undefined;
    const modelValue = this.overrides.defaultModel as unknown as SettingValue | undefined;
    const modelInput: SettingsItem = {
      kind: "input",
      id: "defaultModel",
      label: "Default model",
      description: "Used for new turns when a session or project has no model override.",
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
    const queueMode = this.overrides.queueMode;
    const interactionTimeoutMs = this.overrides.interactionTimeoutMs;
    const compactionThreshold = this.overrides.compactionThreshold;

    return [
      {
        kind: "group", id: "requests", label: "Requests", items: [
          modelInput,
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
        kind: "group", id: "compaction", label: "Compaction", items: [
          {
            kind: "input", id: "compactionThreshold", label: "Context window threshold", type: "number", mode: "live",
            description: "Start automatic compaction when estimated context use reaches this fraction of the model window.",
            ...(compactionThreshold === undefined ? {} : { value: compactionThreshold }),
            default: this.startup.compactionThreshold,
            min: 0.01,
            max: 1,
            step: 0.01,
          },
        ],
      },
      {
        kind: "display", id: "settingsLifetime", label: "Settings lifetime", type: "notice", tone: "info",
        text: "Saved settings persist across Agent restarts. Startup config seeds the initial values; clearing an override restores the startup value.",
      },
    ];
  }

  private async validate(patch: SettingsPatch): Promise<SettingsIssue[]> {
    const issues: SettingsIssue[] = [];
    if (Object.hasOwn(patch, "defaultModel") && patch.defaultModel !== undefined) {
      const selected = parseModelRef(patch.defaultModel);
      if (!selected) {
        issues.push({ inputId: "defaultModel", message: "Choose a provider and model." });
      } else {
        const { models } = await this.modelCatalogItems();
        const model = models.find(({ provider, id }) => provider === selected.provider && id === selected.model);
        if (!model || !this.canRunModel(selected.provider)) {
          issues.push({ inputId: "defaultModel", message: "Choose a model available to the Agent plugin." });
        } else {
          if (selected.effort && model.efforts && !model.efforts.includes(selected.effort)) {
            issues.push({ inputId: "defaultModel", path: "/effort", message: "This model does not support the selected reasoning effort." });
          }
          if (selected.fast === true && model.supportsFast === false) {
            issues.push({ inputId: "defaultModel", path: "/fast", message: "This model does not support fast mode." });
          }
        }
      }
    }
    return issues;
  }

  private async commit(patch: SettingsPatch): Promise<void> {
    const next: RuntimeOverrides = { ...this.overrides };
    for (const [key, value] of Object.entries(patch)) {
      if (key === "defaultModel") {
        const model = parseModelRef(value);
        if (model) next.defaultModel = model;
        else delete next.defaultModel;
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
      if (!stat.isFile() || stat.size > 32_768) throw new Error("Invalid Agent settings file.");
      const parsed: unknown = JSON.parse(await handle.readFile({ encoding: "utf8" }));
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.values)) throw new Error("Invalid Agent settings file.");
      const values = parsed.values;
      if (Object.keys(values).some((key) => !["defaultModel", "queueMode", "interactionTimeoutMs", "compactionThreshold"].includes(key))) {
        throw new Error("Invalid Agent settings file.");
      }
      const result: RuntimeOverrides = {};
      if (Object.hasOwn(values, "defaultModel")) {
        const model = parseModelRef(values.defaultModel);
        if (!model) throw new Error("Invalid Agent settings file.");
        result.defaultModel = model;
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
      await handle.writeFile(JSON.stringify({ version: 1, values }), "utf8");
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
