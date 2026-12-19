import type {
  AgentInteractionEvent,
  AgentScope,
  ContextTransformRulesChangedEvent,
  CallInfo,
  EventEnd,
  PluginContext,
  PluginLifecycleEvent,
  PluginRunInvocation,
  SettingsScopeProvider,
} from "@windline/sdk";
import { SETTINGS_EDITABLE_FIELDS, SETTINGS_EVENT_SCHEMAS } from "@windline/sdk";
import { WindlineAgent } from "./agent.js";
import { handleAgentInteraction, runAgentCli } from "./cli.js";

const editableFields = {
  "agent@1:SessionCreate": ["/title", "/model", "/metadata"],
  "agent@1:SessionTitleGenerated": [],
  "agent@1:SessionDelete": [],
  "agent@1:SessionFork": ["/title", "/metadata"],
  "agent@1:SessionRewind": [],
  "agent@1:TurnStart": ["/metadata"],
  "agent@1:TurnDelta": [],
  "agent@1:RunEnded": [],
  "agent@1:ToolRun": ["/timeoutMs", "/metadata"],
  "agent@1:PreAgentInteraction": ["/prompt", "/options", "/timeoutMs", "/metadata"],
  "agent@1:AgentInteraction": [],
  "agent@1:ModelSwitch": ["/toModel"],
  "agent@1:Compact": ["/model"],
  ...SETTINGS_EDITABLE_FIELDS,
} as const;

const modelRefSchema = {
  type: "object",
  properties: {
    provider: { type: "string", minLength: 1 },
    model: { type: "string", minLength: 1 },
    effort: { enum: ["low", "medium", "high", "xhigh", "max"] },
    fast: { type: "boolean" },
  },
  required: ["provider", "model"],
  additionalProperties: false,
};

const eventSchemas = {
  ...SETTINGS_EVENT_SCHEMAS,
  "agent@1:SessionCreate": {
    type: "object",
    properties: {
      projectId: { type: "string" }, title: { type: "string" }, parentSessionId: { type: "string" },
      parentRunId: { type: "string" },
      model: modelRefSchema, metadata: { type: "object" }, ownerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["projectId", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:SessionTitleGenerated": {
    type: "object",
    properties: { sessionId: { type: "string" }, ownerUserId: { type: "string" } },
    required: ["sessionId", "ownerUserId"],
    additionalProperties: false,
  },
  "agent@1:SessionDelete": {
    type: "object",
    properties: { sessionId: { type: "string" }, ownerUserId: { type: "string" }, caller: { type: "string" } },
    required: ["sessionId", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:SessionFork": {
    type: "object",
    properties: {
      sourceSessionId: { type: "string" }, upToMessageId: { type: "string" }, targetProjectId: { type: "string" },
      title: { type: "string" }, metadata: { type: "object" }, ownerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sourceSessionId", "upToMessageId", "targetProjectId", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:SessionRewind": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, targetMessageId: { type: "string" }, revertedCount: { type: "integer", minimum: 0 },
      ownerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "targetMessageId", "revertedCount", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:TurnStart": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, runId: { type: "string" }, messageId: { type: "string" },
      kind: { enum: ["user", "internal"] }, model: modelRefSchema, untrusted: { type: "boolean" },
      metadata: { type: "object" }, ownerUserId: { type: "string" }, triggerOwnerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "runId", "messageId", "kind", "model", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:TurnDelta": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, runId: { type: "string" }, ownerUserId: { type: "string" }, caller: { type: "string" },
      delta: {
        oneOf: [
          { type: "object", properties: { type: { const: "text_progress" }, charCount: { type: "integer", minimum: 0 } }, required: ["type", "charCount"], additionalProperties: false },
          { type: "object", properties: { type: { const: "reasoning_progress" }, charCount: { type: "integer", minimum: 0 } }, required: ["type", "charCount"], additionalProperties: false },
          { type: "object", properties: { type: { const: "tool_call_started" }, callId: { type: "string" }, toolProvider: { type: "string" }, toolName: { type: "string" }, mediation: { enum: ["windline", "native"] } }, required: ["type", "callId", "toolName", "mediation"], additionalProperties: false },
          { type: "object", properties: { type: { const: "tool_call_finished" }, callId: { type: "string" }, toolProvider: { type: "string" }, toolName: { type: "string" }, mediation: { enum: ["windline", "native"] }, isError: { type: "boolean" }, errorCode: { type: "string" }, cancelled: { type: "boolean" } }, required: ["type", "callId", "toolName", "mediation", "isError"], additionalProperties: false },
          { type: "object", properties: { type: { const: "usage" }, usage: { $ref: "#/$defs/usage" } }, required: ["type", "usage"], additionalProperties: false },
          { type: "object", properties: { type: { const: "compaction" }, compactionId: { type: "string" }, owner: { const: "harness" }, provider: { type: "string" }, trigger: { const: "provider" } }, required: ["type", "compactionId", "owner", "provider", "trigger"], additionalProperties: false },
        ],
      },
    },
    required: ["sessionId", "runId", "delta", "ownerUserId", "caller"],
    additionalProperties: false,
    $defs: { usage: { type: "object", properties: { inputTokens: { type: "number" }, outputTokens: { type: "number" }, reasoningTokens: { type: "number" }, cacheReadTokens: { type: "number" }, cacheWriteTokens: { type: "number" }, contextTokens: { type: "number" }, contextWindow: { type: "number" } }, required: ["inputTokens", "outputTokens"], additionalProperties: false } },
  },
  "agent@1:ToolRun": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, projectId: { type: "string" }, runId: { type: "string" },
      callId: { type: "string" }, toolProvider: { type: "string" }, toolName: { type: "string" },
      untrusted: { type: "boolean" }, timeoutMs: { type: "number" }, metadata: { type: "object" },
      ownerUserId: { type: "string" }, triggerOwnerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "projectId", "runId", "callId", "toolProvider", "toolName", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:PreAgentInteraction": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, runId: { type: "string" }, interactionId: { type: "string" },
      operationRef: { type: "object", properties: { kind: { enum: ["tool_call", "turn", "custom"] }, id: { type: "string" } }, required: ["kind", "id"], additionalProperties: false },
      kind: { type: "string" }, prompt: { type: "string" },
      options: { type: "array", items: { type: "object", properties: { id: { type: "string" }, label: { type: "string" }, description: { type: "string" } }, required: ["id", "label"], additionalProperties: false } },
      timeoutMs: { type: "number" }, metadata: { type: "object" }, ownerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "interactionId", "kind", "prompt", "timeoutMs", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:AgentInteraction": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, runId: { type: "string" }, interactionId: { type: "string" },
      operationRef: { type: "object", properties: { kind: { enum: ["tool_call", "turn", "custom"] }, id: { type: "string" } }, required: ["kind", "id"], additionalProperties: false },
      kind: { type: "string" }, prompt: { type: "string" },
      options: { type: "array", items: { type: "object", properties: { id: { type: "string" }, label: { type: "string" }, description: { type: "string" } }, required: ["id", "label"], additionalProperties: false } },
      timeoutMs: { type: "number" }, expiresAt: { type: "string", format: "date-time" }, metadata: { type: "object" },
      ownerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "interactionId", "kind", "prompt", "timeoutMs", "expiresAt", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:ModelSwitch": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, fromModel: modelRefSchema,
      toModel: { anyOf: [modelRefSchema, { type: "null" }] }, ownerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "toModel", "ownerUserId", "caller"],
    additionalProperties: false,
  },
  "agent@1:Compact": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, compactionId: { type: "string" },
      trigger: { enum: ["auto", "overflow", "manual", "provider"] }, messageCount: { type: "integer", minimum: 0 },
      model: modelRefSchema, owner: { enum: ["plugin", "harness"] }, provider: { type: "string" },
      ownerPluginId: { type: "string" }, ownerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "compactionId", "trigger", "messageCount", "owner", "ownerUserId", "caller"],
    additionalProperties: false,
    allOf: [{
      if: { properties: { owner: { const: "harness" } }, required: ["owner"] },
      then: { required: ["provider"] },
    }],
  },
  "agent@1:RunEnded": {
    type: "object",
    properties: {
      sessionId: { type: "string" }, runId: { type: "string" }, kind: { enum: ["turn", "tool"] },
      outcome: { enum: ["completed", "cancelled", "failed"] }, untrusted: { type: "boolean" },
      usage: { type: "object" }, effortUsed: { enum: ["low", "medium", "high", "xhigh", "max"] },
      errorCode: { type: "string" }, endedAt: { type: "string", format: "date-time" },
      ownerUserId: { type: "string" }, triggerOwnerUserId: { type: "string" }, caller: { type: "string" },
    },
    required: ["sessionId", "runId", "kind", "outcome", "endedAt", "ownerUserId", "caller"],
    additionalProperties: false,
  },
} as const;

function lifecycleHook(eventName: "core:PluginKIA" | "core:PluginMIA" | "core:PluginUnloaded") {
  return {
    end(end: EventEnd) {
      agent?.handleProviderLifecycle(eventName, end.envelope.data as PluginLifecycleEvent);
    },
  };
}

type AgentScopeProvider = ReturnType<WindlineAgent["scope"]>;
const methodNames = [
  "createProject",
  "listProjects",
  "getProject",
  "updateProject",
  "deleteProject",
  "createSession",
  "listSessions",
  "listSubagents",
  "readSubagent",
  "stopSubagent",
  "getSession",
  "getSessionOwner",
  "updateSession",
  "deleteSession",
  "forkSession",
  "rewindSession",
  "getSessionMessages",
  "getMessageFile",
  "getSessionState",
  "sendMessage",
  "sendInterruption",
  "runToolInSession",
  "getRun",
  "cancelRun",
  "interruptSession",
  "cancelQueuedInput",
  "listModels",
  "setSessionModel",
  "compactSession",
  "requestInteraction",
  "respondToInteraction",
  "getSessionUsage",
  "searchMessages",
] as const satisfies ReadonlyArray<keyof AgentScopeProvider>;
const settingsMethodNames = ["open", "refresh", "change", "save", "discard", "action", "close"] as const satisfies ReadonlyArray<keyof SettingsScopeProvider>;

let agent: WindlineAgent | undefined;
let pluginContext: PluginContext | undefined;

const agentScope = new Proxy(Object.create(null) as AgentScopeProvider, {
  ownKeys: () => [...methodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !methodNames.includes(property as typeof methodNames[number])) {
      return undefined;
    }
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        if (!agent) throw new Error("windline-agent has not finished initializing.");
        const implementation = agent.scope()[property as keyof AgentScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      },
    };
  },
});

const settingsScope = new Proxy(Object.create(null) as SettingsScopeProvider, {
  ownKeys: () => [...settingsMethodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !settingsMethodNames.includes(property as typeof settingsMethodNames[number])) return undefined;
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        if (!agent) throw new Error("windline-agent has not finished initializing.");
        const implementation = agent.settingsScope()[property as keyof SettingsScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      },
    };
  },
});

export default {
  scopes: { "agent@1": agentScope, "settings@1": settingsScope },
  editableFields,
  eventSchemas,
  hooks: {
    "core:PluginKIA": lifecycleHook("core:PluginKIA"),
    "core:PluginMIA": lifecycleHook("core:PluginMIA"),
    "core:PluginUnloaded": lifecycleHook("core:PluginUnloaded"),
    "tools@1:ToolJobFinished": {
      end(end: EventEnd) {
        if (!end.cancelled && !end.runError) agent?.handleToolJobFinished(end.envelope.emitter, end.envelope.data);
      },
    },
    "settings@1:Changed": {
      end(end: EventEnd) {
        agent?.invalidateProviderModels(end.envelope.emitter.replace(/^plugin:/, ""));
      },
    },
    "tools@1:ToolsChanged": {
      end() { agent?.invalidateToolIndex(); },
    },
    "context@1:TransformRulesChanged": {
      async end(end: EventEnd) {
        const event = end.envelope.data as ContextTransformRulesChangedEvent;
        if (!Number.isInteger(event.version)) return;
        await agent?.handleTransformRulesChanged().catch(() => {});
      },
    },
    "agent@1:AgentInteraction": {
      async end(end: EventEnd) {
        const event = end.envelope.data as AgentInteractionEvent;
        const signal = agent?.interactionDisplaySignal(event.interactionId);
        if (signal) await handleAgentInteraction(event, signal).catch(() => {});
      },
    },
  },
  run(invocation: PluginRunInvocation) {
    if (!agent || !pluginContext || invocation.context !== pluginContext || invocation.context.name !== "windline-agent") {
      throw new Error("The Agent CLI is not bound to the active windline-agent plugin context.");
    }
    // Core does not expose a self-scope handle. This plugin entry point calls its own guarded scope implementation under the principal bound to its Core context.
    const callInfo: CallInfo = { caller: `plugin:${invocation.context.name}` };
    return runAgentCli(invocation, async <T>(method: keyof AgentScope, ...args: unknown[]): Promise<T> => {
      const implementation = agent!.scope()[method] as (...values: unknown[]) => unknown;
      return await implementation(callInfo, ...args) as T;
    });
  },
  async init(context: PluginContext): Promise<void> {
    pluginContext = context;
    agent = await WindlineAgent.open(context);
  },
  async unload(): Promise<void> {
    await agent?.close();
    agent = undefined;
    pluginContext = undefined;
  },
};
