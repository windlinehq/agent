import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentInteractionEvent,
  AgentScopeProvider,
  CallInfo,
  ConfigRecord,
  ConfigContext,
  ConfigContextOptions,
  ConfigDescription,
  ContextScopeProvider,
  EmitOptions,
  EventEnd,
  EventEnvelope,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceRunResult,
  InferenceScopeProvider,
  ModelRef,
  PermissionCheckInput,
  PluginContext,
  SendMessageInput,
  ToolsScopeProvider,
  ToolInvocationRequest,
  TurnStreamDelta,
} from "@windline/sdk";
import { WindlineAgent } from "../src/agent.js";
import { discardTemporaryDirectory } from "./cleanup";

const pluginName = "windline-agent";
export const surface: CallInfo = { caller: "plugin:test-surface" };
export const background: CallInfo = { caller: "plugin:test-background" };
export const rootProof = { delegation: "root-proof" };
export const ownerProof = { delegation: "owner-proof" };
export const otherProof = { delegation: "other-proof" };
export const model: ModelRef = { provider: "test-inference", model: "test-model" };

function unexpected(): never {
  throw new Error("Unexpected SDK call in agent test.");
}

interface FixtureOptions {
  log?: (message: string) => void;
  approveTools?: boolean;
  config?: ConfigRecord;
  userGrants?: Readonly<Record<string, readonly string[]>>;
  principalUsers?: Readonly<Record<string, string>>;
  principalGrants?: Readonly<Record<string, readonly string[]>>;
  tools?: Readonly<Record<string, ToolsScopeProvider>>;
  contextProvider?: Pick<ContextScopeProvider, "buildSystemPrompt" | "decorateMessage" | "listTransformRules" | "estimateTokens">
    & Partial<Pick<ContextScopeProvider, "computeBudget" | "getCompactionPrompt">>;
  beforeEvent?: (envelope: EventEnvelope, options?: EmitOptions) => boolean | void | Promise<boolean | void>;
  afterEvent?: (end: EventEnd) => void;
  validateProjectConfigPatch?: (plugin: string, patch: ConfigRecord) => void | Promise<void>;
}

const configUpdaters = new WeakMap<PluginContext, (next: ConfigRecord) => Promise<void>>();
const configInvalidators = new WeakMap<PluginContext, (plugin: string) => void>();

const defaultUserGrants = ["agent.projects.read", "agent.projects.write", "agent.sessions.create", "inference.run"];
const defaultPrincipalGrants = {
  [surface.caller]: ["agent.sessions.*"],
  [background.caller]: ["agent.background.execute"],
};

function context(
  dataDir: string,
  providers: Readonly<Record<string, InferenceScopeProvider>>,
  {
    log, tools = {}, config = {}, userGrants = {}, principalUsers = {}, principalGrants = {}, contextProvider, beforeEvent, afterEvent,
    validateProjectConfigPatch,
  }: FixtureOptions,
): PluginContext {
  const proofs = new Map([[rootProof.delegation, "root"], [ownerProof.delegation, "owner-user"], [otherProof.delegation, "other-user"]]);
  const check = ({ permission, delegation, userId, principal, caller }: PermissionCheckInput) => {
    if (delegation !== undefined && caller !== undefined && caller.split(":", 2).join(":") !== `plugin:${pluginName}`) {
      return { allowed: false, reason: "Delegation caller mismatch." };
    }
    const subject = delegation === undefined ? userId : proofs.get(delegation);
    const grants = subject
      ? userGrants[subject] ?? ([...proofs.values()].includes(subject) ? defaultUserGrants : [])
      : principal ? principalGrants[principal] ?? defaultPrincipalGrants[principal] ?? [] : [];
    return {
      allowed: grants.some((grant) => grant === permission || (grant.endsWith(".*") && permission.startsWith(grant.slice(0, -1)))),
      ...(subject ? { userId: subject } : {}),
    };
  };
  const scopes: PluginContext["scopes"] = {
    providers: (ref) => {
      if (ref === "inference@1") return Object.keys(providers);
      if (ref === "tools@1") return Object.keys(tools);
      if (ref === "context@1" && contextProvider) return ["test-context"];
      return [];
    },
    async call(ref, providerName, method, ...args) {
      const caller = { caller: `plugin:${pluginName}` };
      if (ref === "context@1" && providerName === "test-context" && contextProvider) {
        if (method === "buildSystemPrompt") {
          return contextProvider.buildSystemPrompt(caller, args[0] as Parameters<ContextScopeProvider["buildSystemPrompt"]>[1]);
        }
        if (method === "decorateMessage") {
          return contextProvider.decorateMessage(caller, args[0] as Parameters<ContextScopeProvider["decorateMessage"]>[1]);
        }
        if (method === "listTransformRules") return contextProvider.listTransformRules(caller);
        if (method === "estimateTokens") return contextProvider.estimateTokens(caller, args[0] as string);
        if (method === "computeBudget" && contextProvider.computeBudget) {
          return contextProvider.computeBudget(caller, args[0] as Parameters<ContextScopeProvider["computeBudget"]>[1]);
        }
        if (method === "getCompactionPrompt" && contextProvider.getCompactionPrompt) {
          return contextProvider.getCompactionPrompt(caller, args[0] as Parameters<ContextScopeProvider["getCompactionPrompt"]>[1]);
        }
        return unexpected();
      }
      if (ref === "tools@1") {
        const provider = tools[providerName];
        if (!provider) return unexpected();
        if (method === "listTools") return provider.listTools(caller);
        if (method === "invokeTool") {
          const [request] = args as [ToolInvocationRequest];
          return provider.invokeTool(caller, request);
        }
        if (method === "cancelToolRun") {
          const [callId, reason] = args as [string, string?];
          return provider.cancelToolRun(caller, callId, reason);
        }
        return unexpected();
      }
      const provider = providers[providerName];
      if (ref !== "inference@1" || !provider) return unexpected();
      if (method === "listModels") return provider.listModels(caller);
      if (method === "getCapabilities") return provider.getCapabilities(caller);
      if (method === "run") {
        const [request, options] = args as [InferenceRunRequest, InferenceRunOptions?];
        return provider.run(caller, request, options);
      }
      if (method === "compact" && provider.compact) {
        return provider.compact(caller, args[0] as Parameters<NonNullable<InferenceScopeProvider["compact"]>>[1],
          args[1] as Parameters<NonNullable<InferenceScopeProvider["compact"]>>[2]);
      }
      return unexpected();
    },
    as: unexpected,
  };

  let currentConfig = structuredClone(config);
  const persistentContexts = new Map<string, { revision: number; overrides: Record<string, ConfigRecord> }>();
  const openConfigContext = (options: ConfigContextOptions, persisted: boolean): ConfigContext => {
    const stored = persisted
      ? persistentContexts.get(options.id) ?? { revision: 0, overrides: Object.create(null) as Record<string, ConfigRecord> }
      : { revision: 0, overrides: Object.create(null) as Record<string, ConfigRecord> };
    if (persisted) persistentContexts.set(options.id, stored);
    let revision = stored.revision;
    let overrides = structuredClone(stored.overrides);
    return {
      owner: pluginName,
      id: options.id,
      title: options.title ?? options.id,
      persistent: persisted,
      get revision() { return revision; },
      get overrides() { return structuredClone(overrides); },
      async patch(name, patch, expected = revision) {
        if (expected !== revision || (persisted && stored.revision !== revision)) {
          throw new Error("Config context revision is stale. Reopen it and retry.");
        }
        await validateProjectConfigPatch?.(name, structuredClone(patch));
        if (expected !== revision || (persisted && stored.revision !== revision)) {
          throw new Error("Config context revision is stale. Reopen it and retry.");
        }
        const next = Object.assign(Object.create(null), stored.overrides[name] ?? {});
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete next[key];
          else Object.defineProperty(next, key, { value: structuredClone(value), enumerable: true, configurable: true, writable: true });
        }
        const updated = Object.assign(Object.create(null), stored.overrides) as Record<string, ConfigRecord>;
        if (Object.keys(next).length) updated[name] = next;
        else delete updated[name];
        stored.revision++;
        stored.overrides = updated;
        revision = stored.revision;
        overrides = structuredClone(updated);
      },
      async delete() {
        if (persisted && stored.revision !== revision) throw new Error("Config context revision is stale. Reopen it and retry.");
        if (persisted) persistentContexts.delete(options.id);
      },
    };
  };
  const configChangeListeners = new Set<Parameters<PluginContext["config"]["onChange"]>[0]>();
  const configInvalidateListeners = new Set<Parameters<PluginContext["config"]["onInvalidate"]>[0]>();
  const configHandle: PluginContext["config"] = {
    async createContext(options) { return openConfigContext(options, options.persistent ?? false); },
    async getContext(id) {
      const stored = persistentContexts.get(id);
      return stored ? openConfigContext({ id, title: id, persistent: true }, true) : undefined;
    },
    async listContexts() {
      return [...persistentContexts.keys()].map((id) => openConfigContext({ id, title: id, persistent: true }, true));
    },
    capture: () => operation => operation(),
    run: unexpected,
    explain: unexpected,
    get: () => structuredClone(currentConfig),
    onChange(listener) {
      configChangeListeners.add(listener);
      return () => configChangeListeners.delete(listener);
    },
    onInvalidate(listener) {
      configInvalidateListeners.add(listener);
      return () => configInvalidateListeners.delete(listener);
    },
    invalidate() { for (const listener of configInvalidateListeners) listener(pluginName); },
    async list() { return []; },
    async describe(): Promise<ConfigDescription> { return unexpected(); },
    async patch(): Promise<ConfigDescription> { return unexpected(); },
    async action(): Promise<ConfigDescription> { return unexpected(); },
  };
  const pluginContext: PluginContext = {
    name: pluginName,
    dataDir,
    missingWantedScopes: (["inference@1", "tools@1", "context@1"] as const)
      .filter((ref) => scopes.providers(ref).length === 0),
    config: configHandle,
    scopes,
    scope: unexpected,
    log: log ?? (() => {}),
    async emit(ref, event, data, run, options) {
      const envelope = { scope: ref, event, data: structuredClone(data), emitter: pluginName };
      const cancelled = (await beforeEvent?.(envelope, options)) === false;
      const cancels = cancelled ? [{ by: "plugin:test-hook" }] : [];
      const result = cancelled ? undefined : await run?.(envelope);
      afterEvent?.({ envelope, cancelled, cancels, result });
      return { result, cancelled, cancels, errors: [] };
    },
    tokens: {
      verifyDelegation(proof, options) {
        const userId = proofs.get(proof);
        if (!userId || options?.expectedPlugin !== pluginName) throw new Error("Invalid test proof.");
        return { id: proof, userId, plugin: pluginName, issuedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER };
      },
      mint: unexpected,
      verify: unexpected,
      revoke: unexpected,
      revokeProviderTokens: unexpected,
      signDelegation: unexpected,
      revokeDelegation: unexpected,
    },
    permissions: {
      check,
      checkBoth: ({ permissions, first, second }) => ({
        allowed: permissions.every((permission) => check({ ...first, permission }).allowed && check({ ...second, permission }).allowed),
      }),
      mintTokenNode: unexpected,
      getUser: id => [...proofs.values()].includes(id) ? { id, displayName: null, createdAt: 0 } : null,
      listUsers: unexpected,
      createUser: unexpected,
      deleteUser: unexpected,
      getGroup: unexpected,
      listGroups: unexpected,
      createGroup: unexpected,
      deleteGroup: unexpected,
      addUserToGroup: unexpected,
      removeUserFromGroup: unexpected,
      getUserGroups: unexpected,
      attachPrincipal: unexpected,
      detachPrincipal: unexpected,
      resolvePrincipal: principal => principalUsers[principal] ?? null,
      attachAuth: unexpected,
      detachAuth: unexpected,
      resolveAuthAttachment: unexpected,
      listAuthAttachments: unexpected,
      getUserPermissions: unexpected,
      getGroupPermissions: unexpected,
      grantUserPermission: unexpected,
      revokeUserPermission: unexpected,
      denyUserPermission: unexpected,
      removeUserDeny: unexpected,
      grantGroupPermission: unexpected,
      revokeGroupPermission: unexpected,
      denyGroupPermission: unexpected,
      removeGroupDeny: unexpected,
    },
  };
  configUpdaters.set(pluginContext, async (next) => {
    const previous = structuredClone(currentConfig);
    currentConfig = structuredClone(next);
    const committed = structuredClone(currentConfig);
    await Promise.all([...configChangeListeners].map((listener) => listener(committed, previous)));
  });
  configInvalidators.set(pluginContext, (plugin) => {
    for (const listener of configInvalidateListeners) listener(plugin);
  });
  return pluginContext;
}

export function inference(run: InferenceScopeProvider["run"]): InferenceScopeProvider {
  return {
    run,
    async getCapabilities() {
      return {
        provider: model.provider, label: "Test inference", supportsStreaming: true,
        supportsTools: true, supportsStructuredOutput: true, supportsImages: true,
        canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
        triggersOwnCompaction: false, exposesCompactionBoundary: false,
      };
    },
    async listModels() { return []; },
  };
}

export function toolProvider(
  provider: string,
  invokeTool: ToolsScopeProvider["invokeTool"],
  cancelToolRun: ToolsScopeProvider["cancelToolRun"] = unexpected,
  name = "lookup",
): ToolsScopeProvider {
  return {
    async listTools() {
      return [{ name, provider, description: "Look up an entry.", inputSchema: { type: "object" } }];
    },
    invokeTool,
    cancelToolRun,
    getTool: unexpected,
    getToolRun: unexpected,
    listToolRuns: unexpected,
  };
}

export async function createSession(scope: AgentScopeProvider, options?: {
  proof?: { delegation: string };
  selectedModel?: ModelRef | null;
}) {
  const proof = options?.proof ?? ownerProof;
  const project = await scope.createProject(surface, {
    name: "Test project",
    workspaceDir: process.cwd(),
    delegation: proof.delegation,
  });
  const session = await scope.createSession(surface, {
    projectId: project.id,
    delegation: proof.delegation,
    ...(options?.selectedModel === null ? {} : { model: options?.selectedModel ?? model }),
  });
  return { project, session };
}

export interface PendingInference {
  request: InferenceRunRequest;
  options: InferenceRunOptions;
  finish: (result: InferenceRunResult) => void;
}

export function controlledInference() {
  const calls: PendingInference[] = [];
  const waiters: Array<{ index: number; resolve: (call: PendingInference) => void }> = [];
  const provider = inference(async (_call, request, options) => {
    if (!options?.signal) throw new Error("Expected an inference abort signal.");
    const result = Promise.withResolvers<InferenceRunResult>();
    const call = { request, options, finish: result.resolve };
    calls.push(call);
    for (const waiter of waiters.splice(0)) {
      const available = calls[waiter.index];
      if (available) waiter.resolve(available);
      else waiters.push(waiter);
    }
    const abort = () => result.resolve({ reason: "cancelled", text: "" });
    options.signal.addEventListener("abort", abort, { once: true });
    if (options.signal.aborted) abort();
    try {
      return await result.promise;
    } finally {
      options.signal.removeEventListener("abort", abort);
    }
  });
  return {
    provider,
    waitForCall(index: number): Promise<PendingInference> {
      const available = calls[index];
      if (available) return Promise.resolve(available);
      return new Promise((resolve) => waiters.push({ index, resolve }));
    },
    get calls(): readonly PendingInference[] { return calls; },
  };
}

export async function send(
  scope: AgentScopeProvider,
  sessionId: string,
  parts: SendMessageInput["parts"],
  options?: Pick<SendMessageInput, "delivery" | "untrusted" | "outputSchema" | "headers">,
) {
  const deltas: TurnStreamDelta[] = [];
  const done = Promise.withResolvers<Extract<TurnStreamDelta, { type: "finish" }>>();
  const result = await scope.sendMessage(surface, { sessionId, parts, ...ownerProof, ...options }, {
    onDelta(delta) {
      deltas.push(delta);
      if (delta.type === "finish") done.resolve(delta);
    },
  });
  return { ...result, deltas, done: done.promise };
}

export async function withAgent(
  exercise: (fixture: {
    agent: WindlineAgent;
    scope: ReturnType<WindlineAgent["scope"]>;
    context: PluginContext;
    updateConfig: (next: ConfigRecord) => Promise<void>;
    notifyConfigInvalidated: (plugin: string) => void;
    reopenAgent: () => Promise<WindlineAgent>;
    dataDir: string;
    reopen: () => Promise<AgentScopeProvider>;
  }) => Promise<void>,
  providers: Readonly<Record<string, InferenceScopeProvider>> = {},
  options: FixtureOptions = {},
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "windline-agent-test-"));
  let agent: WindlineAgent | undefined;
  const input = context(dataDir, providers, {
    ...options,
    afterEvent(end) {
      options.afterEvent?.(end);
      if (!options.approveTools || end.envelope.event !== "AgentInteraction") return;
      const event = end.envelope.data as AgentInteractionEvent;
      if (event.kind === "approval" && event.metadata?.toolProvider) {
        void agent!.scope().respondToInteraction(surface, event.interactionId, {
          sessionId: event.sessionId, runId: event.runId, operationRef: event.operationRef, approved: true, ...ownerProof,
        });
      }
    },
  });
  try {
    agent = await WindlineAgent.open(input);
    const reopenAgent = async (): Promise<WindlineAgent> => {
      await agent?.close();
      agent = await WindlineAgent.open(input);
      return agent;
    };
    await exercise({
      agent,
      scope: agent.scope(),
      context: input,
      async updateConfig(next) {
        const update = configUpdaters.get(input);
        if (!update) throw new Error("Missing test config updater.");
        await update(next);
      },
      notifyConfigInvalidated(plugin) {
        const invalidate = configInvalidators.get(input);
        if (!invalidate) throw new Error("Missing test config invalidator.");
        invalidate(plugin);
      },
      reopenAgent,
      dataDir,
      async reopen() {
        return (await reopenAgent()).scope();
      },
    });
  } finally {
    try {
      await agent?.close();
    } finally {
      discardTemporaryDirectory(dataDir);
    }
  }
}
