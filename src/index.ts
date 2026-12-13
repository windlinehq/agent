import type { AgentScopeProvider, PluginContext } from "@windline/sdk";
import { WindlineAgent } from "./agent.js";

const methodNames = [
  "createProject",
  "listProjects",
  "getProject",
  "updateProject",
  "deleteProject",
  "createSession",
  "listSessions",
  "getSession",
  "getSessionOwner",
  "updateSession",
  "deleteSession",
  "forkSession",
  "rewindSession",
  "getSessionMessages",
  "getSessionState",
  "sendMessage",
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

let agent: WindlineAgent | undefined;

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

export default {
  scopes: { "agent@1": agentScope },
  async init(context: PluginContext): Promise<void> {
    agent = await WindlineAgent.open(context);
  },
  async unload(): Promise<void> {
    await agent?.close();
    agent = undefined;
  },
};
