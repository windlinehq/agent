import type { AgentScopeProvider, PluginContext } from "@windline/sdk";

const notImplemented = async (..._args: unknown[]): Promise<never> => {
  throw new Error("This agent method is not available yet.");
};

const agentScope = {
  createProject: notImplemented,
  listProjects: notImplemented,
  getProject: notImplemented,
  updateProject: notImplemented,
  deleteProject: notImplemented,
  createSession: notImplemented,
  listSessions: notImplemented,
  getSession: notImplemented,
  getSessionOwner: notImplemented,
  updateSession: notImplemented,
  deleteSession: notImplemented,
  forkSession: notImplemented,
  rewindSession: notImplemented,
  getSessionMessages: notImplemented,
  getSessionState: notImplemented,
  sendMessage: notImplemented,
  runToolInSession: notImplemented,
  getRun: notImplemented,
  cancelRun: notImplemented,
  interruptSession: notImplemented,
  cancelQueuedInput: notImplemented,
  listModels: notImplemented,
  setSessionModel: notImplemented,
  compactSession: notImplemented,
  requestInteraction: notImplemented,
  respondToInteraction: notImplemented,
  getSessionUsage: notImplemented,
  searchMessages: notImplemented,
} satisfies AgentScopeProvider;

export default {
  scopes: { "agent@1": agentScope },
  init(_context: PluginContext): void {},
};
