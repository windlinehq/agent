import { createHash } from "node:crypto";
import type {
  AgentAuthOptions,
  AgentScopeProvider,
  CallInfo,
  CancelRunOptions,
  CompactSessionOptions,
  CompactSessionResult,
  CreateProjectInput,
  CreateSessionInput,
  ForkSessionOptions,
  GetRunOptions,
  GetSessionMessagesOptions,
  InferenceRunRequest,
  InferenceRunResult,
  InferenceStreamEvent,
  InteractionRequest,
  InteractionResponse,
  JsonSchema,
  ListModelsFilter,
  ListSessionsFilter,
  Message,
  MessagePart,
  ModelInfo,
  ModelRef,
  Project,
  RewindSessionResult,
  RunId,
  RunRecord,
  SearchMessagesQuery,
  SendMessageInput,
  SendMessageOptions,
  SendMessageResult,
  Session,
  SessionOwnerInfo,
  SessionState,
  SessionUsage,
  TokenUsage,
  UpdateProjectPatch,
  UpdateSessionPatch,
} from "@windline/sdk";
import type { PluginContext } from "@windline/sdk";
import { AgentStore, decodeRunRow, getRunRow, newId, nowIso, readAttachment, writeAttachment as saveAttachment } from "./store.js";

type QueueRow = {
  id: string;
  run_id: string;
  session_id: string;
  kind: "turn" | "tool";
  message_id: string | null;
  payload_json: string;
  delivery: "queue" | "interrupt";
  caller: string;
  created_at: string;
};

type TurnPayload = { inputId: string; outputSchema?: JsonSchema };
type ActiveRun = { runId: string; controller: AbortController };

const defaultPageSize = 50;
const maxPageSize = 500;
const maxMessagePageSize = 2_000;

function parseCursor(cursor: string | undefined): { createdAt: string; id: string } | undefined {
  if (cursor === undefined) return undefined;
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (typeof decoded !== "object" || decoded === null || !("createdAt" in decoded) || !("id" in decoded)) {
      throw new Error();
    }
    const value = decoded as { createdAt: unknown; id: unknown };
    if (typeof value.createdAt !== "string" || typeof value.id !== "string") throw new Error();
    return { createdAt: value.createdAt, id: value.id };
  } catch {
    throw new TypeError("Invalid session cursor.");
  }
}

function formatCursor(cursor: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function validateString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
}

function validateModel(model: ModelRef | undefined): void {
  if (model === undefined) return;
  validateString(model.provider, "Model provider");
  validateString(model.model, "Model name");
}

function safeCallback(callback: SendMessageOptions["onDelta"], delta: Parameters<NonNullable<SendMessageOptions["onDelta"]>>[0]): void {
  try {
    callback?.(delta);
  } catch {
    // A caller's display callback must not fail the provider run.
  }
}

export class WindlineAgent {
  readonly store: AgentStore;
  private readonly context: PluginContext;
  private readonly callbacks = new Map<string, SendMessageOptions["onDelta"]>();
  private readonly workers = new Map<string, Promise<void>>();
  private readonly activeRuns = new Map<string, ActiveRun>();
  private closing = false;
  private closePromise: Promise<void> | undefined;

  private constructor(context: PluginContext, store: AgentStore) {
    this.context = context;
    this.store = store;
  }

  static async open(context: PluginContext): Promise<WindlineAgent> {
    const store = await AgentStore.open(context.dataDir);
    const agent = new WindlineAgent(context, store);
    agent.clearStaleQueue();
    return agent;
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const queued = this.store.db.query("SELECT run_id FROM queue").all() as Array<{ run_id: string }>;
    this.store.db.query("DELETE FROM queue").run();
    for (const { run_id: runId } of queued) this.finishQueuedRun(runId, "cancelled", "Plugin stopped before the run started.");
    for (const active of this.activeRuns.values()) active.controller.abort();
    this.closePromise = (async () => {
      await Promise.allSettled([...this.workers.values()]);
      this.callbacks.clear();
      this.store.close();
    })();
    return this.closePromise;
  }

  scope(): AgentScopeProvider {
    return {
      createProject: (_call, input) => this.createProject(input),
      listProjects: (_call, opts) => this.listProjects(opts),
      getProject: (_call, projectId, opts) => this.getProject(projectId, opts),
      updateProject: (_call, projectId, patch, opts) => this.updateProject(projectId, patch, opts),
      deleteProject: (_call, projectId, opts) => this.deleteProject(projectId, opts),
      createSession: (call, input) => this.createSession(call, input),
      listSessions: (_call, filter) => this.listSessions(filter),
      getSession: (_call, sessionId, opts) => this.getSession(sessionId, opts),
      getSessionOwner: (_call, sessionId) => this.getSessionOwner(sessionId),
      updateSession: (_call, sessionId, patch, opts) => this.updateSession(sessionId, patch, opts),
      deleteSession: (_call, sessionId, opts) => this.deleteSession(sessionId, opts),
      forkSession: (_call, sessionId, opts) => this.forkSession(sessionId, opts),
      rewindSession: (_call, sessionId, targetMessageId, opts) => this.rewindSession(sessionId, targetMessageId, opts),
      getSessionMessages: (_call, sessionId, opts) => this.getSessionMessages(sessionId, opts),
      getSessionState: (_call, sessionId, opts) => this.getSessionState(sessionId, opts),
      sendMessage: (call, input, opts) => this.sendMessage(call, input, opts),
      runToolInSession: () => this.notAvailable("runToolInSession"),
      getRun: (_call, runId, opts) => this.getRun(runId, opts),
      cancelRun: (_call, sessionId, runId, opts) => this.cancelRun(sessionId, runId, opts),
      interruptSession: (_call, sessionId, opts) => this.interruptSession(sessionId, opts),
      cancelQueuedInput: (_call, sessionId, inputId, opts) => this.cancelQueuedInput(sessionId, inputId, opts),
      listModels: (_call, filter) => this.listModels(filter),
      setSessionModel: (_call, sessionId, model, opts) => this.setSessionModel(sessionId, model, opts),
      compactSession: () => this.notAvailable("compactSession"),
      requestInteraction: () => this.notAvailable("requestInteraction"),
      respondToInteraction: () => this.notAvailable("respondToInteraction"),
      getSessionUsage: (_call, sessionId, opts) => this.getSessionUsage(sessionId, opts),
      searchMessages: (_call, query) => this.searchMessages(query),
    };
  }

  private notAvailable(method: string): never {
    throw new Error(`${method} is not available in this version.`);
  }

  private verify(delegation: string | undefined): string {
    validateString(delegation, "Delegation proof");
    return this.context.tokens.verifyDelegation(delegation, { expectedPlugin: this.context.name }).userId;
  }

  private sessionForUser(sessionId: string, delegation: string | undefined): Session {
    const userId = this.verify(delegation);
    const session = this.store.getSession(sessionId);
    if (!session) throw new Error(`Session ${JSON.stringify(sessionId)} was not found.`);
    if (session.ownerUserId !== userId && userId !== "root") {
      throw new Error("The verified user does not own this session.");
    }
    return session;
  }

  private createProject(input: CreateProjectInput): Promise<Project> {
    this.verify(input.delegation);
    validateString(input.name, "Project name");
    validateString(input.workspaceDir, "Workspace directory");
    validateModel(input.defaultModel);
    return Promise.resolve(this.store.createProject({
      id: newId(),
      name: input.name.trim(),
      workspaceDir: input.workspaceDir,
      ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }));
  }

  private listProjects(opts: AgentAuthOptions): Promise<Project[]> {
    this.verify(opts?.delegation);
    return Promise.resolve(this.store.listProjects());
  }

  private getProject(projectId: string, opts: AgentAuthOptions): Promise<Project | null> {
    this.verify(opts?.delegation);
    return Promise.resolve(this.store.getProject(projectId));
  }

  private updateProject(projectId: string, patch: UpdateProjectPatch, opts: AgentAuthOptions): Promise<Project> {
    this.verify(opts?.delegation);
    if (patch.name !== undefined) validateString(patch.name, "Project name");
    if (patch.workspaceDir !== undefined) validateString(patch.workspaceDir, "Workspace directory");
    validateModel(patch.defaultModel);
    return Promise.resolve(this.store.updateProject(projectId, patch));
  }

  private async deleteProject(projectId: string, opts: AgentAuthOptions): Promise<void> {
    this.verify(opts?.delegation);
    const sessions = this.store.db.query("SELECT id FROM sessions WHERE project_id = ?").all(projectId) as Array<{ id: string }>;
    for (const session of sessions) await this.interruptSessionInternal(session.id);
    this.store.deleteProject(projectId);
  }

  private createSession(call: CallInfo, input: CreateSessionInput): Promise<Session> {
    validateString(input.projectId, "Project id");
    validateModel(input.model);
    const project = this.store.getProject(input.projectId);
    if (!project) throw new Error(`Project ${JSON.stringify(input.projectId)} was not found.`);

    let ownerUserId: string;
    let parentSessionId = input.parentSessionId;
    if (input.delegation) {
      ownerUserId = this.verify(input.delegation);
      if (parentSessionId) {
        const parent = this.store.getSession(parentSessionId);
        if (!parent) throw new Error(`Parent session ${JSON.stringify(parentSessionId)} was not found.`);
        if (ownerUserId !== parent.ownerUserId && ownerUserId !== "root") {
          throw new Error("The verified user does not own the parent session.");
        }
      }
    } else if (input.parentRunId) {
      const run = getRunRow(this.store.db, input.parentRunId);
      if (!run || run.status !== "running") throw new Error("parentRunId must identify a running parent turn.");
      const parent = this.store.getSession(run.session_id);
      if (!parent) throw new Error("The parent session no longer exists.");
      if (parentSessionId && parentSessionId !== parent.id) throw new Error("parentSessionId does not match parentRunId.");
      parentSessionId = parent.id;
      ownerUserId = parent.ownerUserId;
    } else {
      throw new TypeError("A delegation proof or active parentRunId is required.");
    }

    return Promise.resolve(this.store.createSession({
      id: newId(),
      projectId: input.projectId,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.model ? { model: input.model } : {}),
      ...(parentSessionId ? { parentSessionId } : {}),
      ownerUserId,
      caller: call.caller,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }));
  }

  private listSessions(filter: ListSessionsFilter): Promise<{ sessions: Session[]; nextCursor?: string }> {
    const userId = this.verify(filter?.delegation);
    const limit = filter.limit ?? defaultPageSize;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize) {
      throw new RangeError(`Session list limit must be between 1 and ${maxPageSize}.`);
    }
    const page = this.store.listSessions({
      ...(userId === "root" ? {} : { ownerUserId: userId }),
      ...(filter.projectId ? { projectId: filter.projectId } : {}),
      ...(filter.parentSessionId ? { parentSessionId: filter.parentSessionId } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      limit,
      ...(parseCursor(filter.cursor) ? { cursor: parseCursor(filter.cursor) } : {}),
    });
    return Promise.resolve({
      sessions: page.sessions,
      ...(page.nextCursor ? { nextCursor: formatCursor(page.nextCursor) } : {}),
    });
  }

  private getSession(sessionId: string, opts: AgentAuthOptions): Promise<Session | null> {
    this.sessionForUser(sessionId, opts?.delegation);
    return Promise.resolve(this.store.getSession(sessionId));
  }

  private getSessionOwner(sessionId: string): Promise<SessionOwnerInfo> {
    const session = this.store.getSession(sessionId);
    return Promise.resolve(session ? {
      sessionId,
      exists: true,
      ownerUserId: session.ownerUserId,
      status: session.status,
    } : { sessionId, exists: false });
  }

  private updateSession(sessionId: string, patch: UpdateSessionPatch, opts: AgentAuthOptions): Promise<Session> {
    this.sessionForUser(sessionId, opts?.delegation);
    if (patch.title !== undefined && typeof patch.title !== "string") throw new TypeError("Session title must be a string.");
    if (patch.status !== undefined && patch.status !== "active" && patch.status !== "archived") {
      throw new TypeError("Session status must be active or archived.");
    }
    return Promise.resolve(this.store.updateSession(sessionId, patch));
  }

  private async deleteSession(sessionId: string, opts: AgentAuthOptions): Promise<void> {
    this.sessionForUser(sessionId, opts?.delegation);
    await this.interruptSessionInternal(sessionId);
    this.store.deleteSession(sessionId);
  }

  private forkSession(sessionId: string, opts: ForkSessionOptions): Promise<Session> {
    const source = this.sessionForUser(sessionId, opts?.delegation);
    const targetProjectId = opts.projectId ?? source.projectId;
    if (!this.store.getProject(targetProjectId)) throw new Error(`Project ${JSON.stringify(targetProjectId)} was not found.`);
    const sourceRows = this.store.db.query(`
      SELECT * FROM messages WHERE session_id = ? AND reverted = 0 ORDER BY seq
    `).all(sessionId) as Array<{ id: string; seq: number; role: Message["role"]; kind: Message["kind"];
      untrusted: number; caller: string; owner_user_id: string; trigger_owner_user_id: string | null;
      parts_json: string; aborted: number; created_at: string }>;
    const selected = opts.upToMessageId === undefined
      ? sourceRows.at(-1)
      : sourceRows.find((message) => message.id === opts.upToMessageId);
    if (opts.upToMessageId !== undefined && !selected) throw new Error("upToMessageId was not found in the source transcript.");
    const forkId = newId();
    const fork = this.store.createSession({
      id: forkId,
      projectId: targetProjectId,
      ...(opts.title ?? source.title ? { title: opts.title ?? source.title } : {}),
      ...(source.model ? { model: source.model } : {}),
      ownerUserId: source.ownerUserId,
      caller: source.caller,
      ...(selected ? { forkedFrom: { sessionId, upToMessageId: selected.id } } : {}),
      ...(source.metadata ? { metadata: source.metadata } : {}),
    });
    if (selected) {
      for (const message of sourceRows) {
        if (message.seq > selected.seq) break;
        const parts = JSON.parse(message.parts_json) as MessagePart[];
        this.store.insertMessage({
          id: newId(),
          sessionId: forkId,
          role: message.role,
          kind: message.kind,
          ...(message.untrusted ? { untrusted: true } : {}),
          caller: message.caller,
          ownerUserId: message.owner_user_id,
          ...(message.trigger_owner_user_id ? { triggerOwnerUserId: message.trigger_owner_user_id } : {}),
          parts,
          ...(message.aborted ? { aborted: true } : {}),
          createdAt: message.created_at,
        });
      }
    }
    return Promise.resolve(fork);
  }

  private rewindSession(sessionId: string, targetMessageId: string, opts: AgentAuthOptions): Promise<RewindSessionResult> {
    this.sessionForUser(sessionId, opts?.delegation);
    const target = this.store.getMessageRow(targetMessageId, sessionId);
    if (!target || target.reverted) throw new Error("Target message was not found in the active transcript.");
    return Promise.resolve({ sessionId, revertedMessageIds: this.store.setReverted(sessionId, target.seq) });
  }

  private getSessionMessages(sessionId: string, opts: GetSessionMessagesOptions): Promise<Message[]> {
    this.sessionForUser(sessionId, opts?.delegation);
    const limit = opts.limit ?? maxMessagePageSize;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxMessagePageSize) {
      throw new RangeError(`Message list limit must be between 1 and ${maxMessagePageSize}.`);
    }
    if (opts.afterSeq !== undefined && (!Number.isInteger(opts.afterSeq) || opts.afterSeq < 0)) {
      throw new RangeError("afterSeq must be a non-negative integer.");
    }
    return Promise.resolve(this.store.getMessages(sessionId, {
      ...(opts.afterSeq === undefined ? {} : { afterSeq: opts.afterSeq }),
      limit,
      includeReverted: opts.includeReverted ?? false,
    }));
  }

  private getSessionState(sessionId: string, opts: AgentAuthOptions): Promise<SessionState> {
    const session = this.sessionForUser(sessionId, opts?.delegation);
    const running = this.store.db.query(`
      SELECT id FROM runs WHERE session_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1
    `).get(sessionId) as { id: string } | null;
    const queue = this.store.db.query(`
      SELECT run_id, delivery, caller, created_at, payload_json FROM queue
      WHERE session_id = ? ORDER BY CASE delivery WHEN 'interrupt' THEN 0 ELSE 1 END, created_at, id
    `).all(sessionId) as Array<{ run_id: string; delivery: "queue" | "interrupt"; caller: string; created_at: string; payload_json: string }>;
    const project = this.store.getProject(session.projectId);
    const last = this.store.db.query(`
      SELECT usage_json FROM runs WHERE session_id = ? AND usage_json IS NOT NULL ORDER BY ended_at DESC LIMIT 1
    `).get(sessionId) as { usage_json: string } | null;
    return Promise.resolve({
      session,
      ...((session.model ?? project?.defaultModel) ? { effectiveModel: session.model ?? project?.defaultModel } : {}),
      ...(running ? { activeRunId: running.id } : {}),
      compacting: false,
      queuedInputs: queue.map((row) => ({
        inputId: (JSON.parse(row.payload_json) as TurnPayload).inputId,
        runId: row.run_id,
        delivery: row.delivery,
        caller: row.caller,
        queuedAt: row.created_at,
      })),
      ...(last ? { lastUsage: JSON.parse(last.usage_json) as SessionState["lastUsage"] } : {}),
    });
  }

  private async sendMessage(call: CallInfo, input: SendMessageInput, opts?: SendMessageOptions): Promise<SendMessageResult> {
    if (this.closing) throw new Error("windline-agent is stopping.");
    const session = this.sessionForUser(input.sessionId, input.delegation);
    if (!Array.isArray(input.parts) || input.parts.length === 0) throw new TypeError("Message parts must be a non-empty array.");
    const delivery = input.delivery ?? "queue";
    if (delivery !== "queue" && delivery !== "interrupt") throw new TypeError("Delivery must be queue or interrupt.");
    const kind = input.kind ?? "user";
    if (kind !== "user" && kind !== "internal") throw new TypeError("Message kind must be user or internal.");

    const runId = newId();
    const inputId = newId();
    const messageId = newId();
    const parts: MessagePart[] = [];
    for (const part of input.parts) {
      if (!part || typeof part !== "object") throw new TypeError("Each message part must be an object.");
      if (part.type === "text") {
        if (typeof part.text !== "string") throw new TypeError("Text parts must contain a string.");
        parts.push({ type: "text", text: part.text });
      } else if (part.type === "file") {
        parts.push(await saveAttachment(this.store.blobsDir, part));
      } else {
        throw new TypeError("Message part type must be text or file.");
      }
    }
    const runCreatedAt = nowIso();
    const triggerOwnerUserId = input.triggerContext?.triggerOwnerUserId;
    this.store.insertMessage({
      id: messageId,
      sessionId: input.sessionId,
      role: "user",
      kind,
      ...(input.untrusted ? { untrusted: true } : {}),
      caller: call.caller,
      ownerUserId: session.ownerUserId,
      ...(triggerOwnerUserId ? { triggerOwnerUserId } : {}),
      runId,
      parts,
    });
    this.store.db.query(`
      INSERT INTO runs (
        id, session_id, kind, inference_provider, model_json, owner_user_id,
        trigger_owner_user_id, trigger_id, grant_id, caller, untrusted, message_id,
        status, outcome, created_at
      ) VALUES (?, ?, 'turn', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, ?)
    `).run(
      runId,
      input.sessionId,
      session.ownerUserId,
      triggerOwnerUserId ?? null,
      input.triggerContext?.triggerId ?? null,
      input.triggerContext?.grantId ?? null,
      call.caller,
      input.untrusted ? 1 : 0,
      messageId,
      runCreatedAt,
    );
    const existingCount = (this.store.db.query("SELECT COUNT(*) AS count FROM queue WHERE session_id = ?")
      .get(input.sessionId) as { count: number }).count;
    const active = this.activeRuns.get(input.sessionId);
    const queued = existingCount > 0 || active !== undefined;
    this.store.db.query(`
      INSERT INTO queue (id, run_id, session_id, kind, message_id, payload_json, delivery, caller, created_at)
      VALUES (?, ?, ?, 'turn', ?, ?, ?, ?, ?)
    `).run(
      runId,
      runId,
      input.sessionId,
      messageId,
      JSON.stringify({ inputId, ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}) } satisfies TurnPayload),
      delivery,
      call.caller,
      runCreatedAt,
    );
    if (opts?.onDelta) this.callbacks.set(runId, opts.onDelta);
    if (delivery === "interrupt") this.activeRuns.get(input.sessionId)?.controller.abort();
    this.scheduleDrain(input.sessionId);
    return { messageId, inputId, runId, queued };
  }

  private getRun(runId: string, opts?: GetRunOptions): Promise<RunRecord | null> {
    if (opts?.delegation) this.verify(opts.delegation);
    const row = getRunRow(this.store.db, runId);
    if (!row) return Promise.resolve(null);
    if (opts?.delegation) {
      const userId = this.verify(opts.delegation);
      if (userId !== row.owner_user_id && userId !== "root") throw new Error("The verified user does not own this run.");
    }
    return Promise.resolve(decodeRunRow(row));
  }

  private async cancelRun(sessionId: string, runId: string, opts?: CancelRunOptions): Promise<{ cancelled: boolean; wasQueued: boolean }> {
    if (opts?.delegation) this.sessionForUser(sessionId, opts.delegation);
    const row = getRunRow(this.store.db, runId);
    if (!row || row.session_id !== sessionId || row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
      return { cancelled: false, wasQueued: false };
    }
    const queued = this.store.db.query("SELECT id FROM queue WHERE run_id = ? AND session_id = ?")
      .get(runId, sessionId) as { id: string } | null;
    if (queued) {
      this.store.db.query("DELETE FROM queue WHERE id = ?").run(queued.id);
      this.finishQueuedRun(runId, "cancelled", opts?.reason ?? "Run cancelled.");
      return { cancelled: true, wasQueued: true };
    }
    const active = this.activeRuns.get(sessionId);
    if (active?.runId !== runId) return { cancelled: false, wasQueued: false };
    active.controller.abort();
    return { cancelled: true, wasQueued: false };
  }

  private async interruptSession(sessionId: string, opts: { delegation: string }): Promise<{
    cancelledRunId?: string;
    droppedRunIds: string[];
    cancelledSubagentIds: string[];
  }> {
    this.sessionForUser(sessionId, opts?.delegation);
    return this.interruptSessionInternal(sessionId);
  }

  private async interruptSessionInternal(sessionId: string): Promise<{
    cancelledRunId?: string;
    droppedRunIds: string[];
    cancelledSubagentIds: string[];
  }> {
    const active = this.activeRuns.get(sessionId);
    active?.controller.abort();
    const queued = this.store.db.query("SELECT run_id FROM queue WHERE session_id = ? ORDER BY created_at, id")
      .all(sessionId) as Array<{ run_id: string }>;
    this.store.db.query("DELETE FROM queue WHERE session_id = ?").run(sessionId);
    const droppedRunIds = queued.map(({ run_id }) => run_id);
    for (const runId of droppedRunIds) this.finishQueuedRun(runId, "cancelled", "Session interrupted.");

    const children = this.store.db.query(`
      SELECT DISTINCT s.id FROM sessions AS s
      LEFT JOIN runs AS r ON r.session_id = s.id AND r.status = 'running'
      LEFT JOIN queue AS q ON q.session_id = s.id
      WHERE s.parent_session_id = ? AND (r.id IS NOT NULL OR q.id IS NOT NULL)
    `).all(sessionId) as Array<{ id: string }>;
    const cancelledSubagentIds: string[] = [];
    for (const child of children) {
      const result = await this.interruptSessionInternal(child.id);
      if (result.cancelledRunId || result.droppedRunIds.length > 0 || result.cancelledSubagentIds.length > 0) {
        cancelledSubagentIds.push(child.id, ...result.cancelledSubagentIds);
      }
    }
    const worker = this.workers.get(sessionId);
    if (worker) await worker;
    return {
      ...(active ? { cancelledRunId: active.runId } : {}),
      droppedRunIds,
      cancelledSubagentIds,
    };
  }

  private cancelQueuedInput(sessionId: string, inputId: string, opts: AgentAuthOptions): Promise<boolean> {
    this.sessionForUser(sessionId, opts?.delegation);
    const rows = this.store.db.query("SELECT id, run_id, payload_json FROM queue WHERE session_id = ?")
      .all(sessionId) as Array<{ id: string; run_id: string; payload_json: string }>;
    const row = rows.find((item) => (JSON.parse(item.payload_json) as TurnPayload).inputId === inputId);
    if (!row) return Promise.resolve(false);
    this.store.db.query("DELETE FROM queue WHERE id = ?").run(row.id);
    this.finishQueuedRun(row.run_id, "cancelled", "Queued input cancelled.");
    return Promise.resolve(true);
  }

  private listModels(filter?: ListModelsFilter): Promise<ModelInfo[]> {
    const providers = filter?.provider ? [filter.provider] : this.context.scopes.providers("inference@1");
    return Promise.all(providers.map(async (provider) => {
      const models = await this.context.scopes.call("inference@1", provider, "listModels") as ModelInfo[];
      return models.map((model) => ({ ...model, provider }));
    })).then((models) => models.flat());
  }

  private setSessionModel(sessionId: string, model: ModelRef | null, opts: AgentAuthOptions): Promise<Session> {
    this.sessionForUser(sessionId, opts?.delegation);
    validateModel(model ?? undefined);
    const updated = this.store.updateSession(sessionId, { model });
    return Promise.resolve(updated);
  }

  private getSessionUsage(sessionId: string, opts: AgentAuthOptions): Promise<SessionUsage> {
    this.sessionForUser(sessionId, opts?.delegation);
    const rows = this.store.db.query(`
      SELECT id, model_json, usage_json, ended_at FROM runs
      WHERE session_id = ? AND kind = 'turn' AND outcome = 'completed' AND usage_json IS NOT NULL
      ORDER BY ended_at
    `).all(sessionId) as Array<{ id: string; model_json: string | null; usage_json: string; ended_at: string | null }>;
    const totals: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    const byModel: Record<string, TokenUsage> = {};
    const runs: SessionUsage["runs"] = [];
    for (const row of rows) {
      const usage = JSON.parse(row.usage_json) as TokenUsage;
      const model = row.model_json ? JSON.parse(row.model_json) as ModelRef : undefined;
      if (!model) continue;
      addUsage(totals, usage);
      const key = `${model.provider}/${model.model}`;
      byModel[key] ??= { inputTokens: 0, outputTokens: 0 };
      addUsage(byModel[key], usage);
      runs.push({ runId: row.id, model, usage, completedAt: row.ended_at ?? nowIso() });
    }
    return Promise.resolve({ totals, byModel, runs });
  }

  private searchMessages(query: SearchMessagesQuery): Promise<Array<{
    sessionId: string;
    messageId: string;
    seq: number;
    snippet: string;
  }>> {
    let permittedSessionIds: Set<string> | undefined;
    if (query.delegation) {
      const userId = this.verify(query.delegation);
      if (userId !== "root") {
        const rows = this.store.db.query("SELECT id FROM sessions WHERE owner_user_id = ?").all(userId) as Array<{ id: string }>;
        permittedSessionIds = new Set(rows.map(({ id }) => id));
      }
    } else if (query.callerSessionId && query.parentRunId) {
      const run = getRunRow(this.store.db, query.parentRunId);
      if (!run || run.session_id !== query.callerSessionId || run.status !== "running") {
        throw new Error("callerSessionId and parentRunId must identify an active turn.");
      }
      permittedSessionIds = new Set([query.callerSessionId]);
    } else {
      throw new TypeError("A delegation proof or active parent run is required.");
    }
    const limit = query.limit ?? defaultPageSize;
    if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize) throw new RangeError("Search limit is out of range.");
    const matches = this.store.findMessages(query.text, {
      ...(query.sessionId ? { sessionId: query.sessionId } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      limit,
    });
    if (permittedSessionIds) return Promise.resolve(matches.filter((match) => permittedSessionIds!.has(match.sessionId)));
    return Promise.resolve(matches);
  }

  private scheduleDrain(sessionId: string): void {
    if (this.workers.has(sessionId)) return;
    let failed = false;
    const worker = Promise.resolve().then(() => this.drainSession(sessionId)).catch((error: unknown) => {
      failed = true;
      const message = error instanceof Error ? error.message : String(error);
      try {
        this.context.log(`Run queue for session ${JSON.stringify(sessionId)} stopped: ${message}`);
      } catch {}
      try {
        const rows = this.store.db.query("SELECT run_id FROM queue WHERE session_id = ?").all(sessionId) as Array<{ run_id: string }>;
        this.store.db.query("DELETE FROM queue WHERE session_id = ?").run(sessionId);
        for (const { run_id: runId } of rows) this.finishQueuedRun(runId, "failed", message, "agent_error");
      } catch {}
    }).finally(() => {
      if (this.workers.get(sessionId) === worker) this.workers.delete(sessionId);
      if (!failed && !this.closing && this.hasQueuedRuns(sessionId)) this.scheduleDrain(sessionId);
    });
    this.workers.set(sessionId, worker);
  }

  private async drainSession(sessionId: string): Promise<void> {
    while (true) {
      const row = this.store.db.query(`
        SELECT * FROM queue WHERE session_id = ?
        ORDER BY CASE delivery WHEN 'interrupt' THEN 0 ELSE 1 END, created_at, id
        LIMIT 1
      `).get(sessionId) as QueueRow | null;
      if (!row) return;
      this.store.db.query("DELETE FROM queue WHERE id = ?").run(row.id);
      const run = getRunRow(this.store.db, row.run_id);
      if (!run || run.status !== "queued") continue;
      try {
        if (row.kind === "turn") await this.runTurn(row, run);
        else this.finishQueuedRun(row.run_id, "failed", "Unsupported queued run kind.");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.failRun(row.run_id, message, "agent_error");
      }
    }
  }

  private async runTurn(queue: QueueRow, runRow: NonNullable<ReturnType<typeof getRunRow>>): Promise<void> {
    const session = this.store.getSession(queue.session_id);
    const message = queue.message_id ? this.store.getMessageRow(queue.message_id, queue.session_id) : null;
    if (!session || !message) {
      this.finishQueuedRun(queue.run_id, "failed", "Queued message or session is missing.");
      return;
    }
    const project = this.store.getProject(session.projectId);
    const model = session.model ?? project?.defaultModel;
    if (!model) {
      this.finishQueuedRun(queue.run_id, "failed", "No model is configured for this session or project.", "model_not_configured");
      return;
    }
    const providers = this.context.scopes.providers("inference@1");
    if (!providers.includes(model.provider)) {
      this.finishQueuedRun(queue.run_id, "failed", `Inference provider ${JSON.stringify(model.provider)} is unavailable.`, "provider_unavailable");
      return;
    }

    const controller = new AbortController();
    this.activeRuns.set(session.id, { runId: queue.run_id, controller });
    const startedAt = nowIso();
    this.store.db.query(`
      UPDATE runs SET status = 'running', started_at = ?, inference_provider = ?, model_json = ? WHERE id = ?
    `).run(startedAt, model.provider, JSON.stringify(model), queue.run_id);
    const payload = JSON.parse(queue.payload_json) as TurnPayload;
    const contentParts = JSON.parse(message.parts_json) as MessagePart[];
    const attachments = new Map<string, string>();
    const inferenceParts = contentParts.map((part) => {
      if (part.type === "file") {
        attachments.set(part.blobId, part.mimeType);
        return {
          type: "attachment_ref" as const,
          attachmentId: part.blobId,
          kind: "file" as const,
          mimeType: part.mimeType,
          ...(part.name ? { name: part.name } : {}),
          sizeBytes: part.sizeBytes,
        };
      }
      if (part.type === "text" || part.type === "reasoning") return part;
      if (part.type === "tool_call" || part.type === "tool_result") return part;
      if (part.type === "compaction") return { type: "compaction" as const, summary: part.summary, coversThroughMessageId: part.coversThroughMessageId };
      return { type: "text" as const, text: part.text };
    });
    const entryValue = {
      role: "user" as const,
      kind: "message" as const,
      status: "completed" as const,
      untrusted: message.untrusted === 1,
      parts: inferenceParts,
    };
    const entry = {
      id: message.id,
      seq: message.seq,
      ...entryValue,
      hash: createHash("sha256").update(JSON.stringify(entryValue)).digest("hex"),
      createdAt: Date.parse(message.created_at),
    };
    const request: InferenceRunRequest = {
      runId: queue.run_id,
      ownerUserId: session.ownerUserId,
      workspaceDir: project?.workspaceDir,
      model: model.model,
      ...(model.effort ? { effort: model.effort } : {}),
      ...(model.fast === undefined ? {} : { fast: model.fast }),
      allowNativeTools: false,
      ...(payload.outputSchema ? { outputSchema: payload.outputSchema } : {}),
      handoff: {
        version: 1,
        sessionId: session.id,
        runId: queue.run_id,
        target: model,
        entries: [entry],
        input: { fromEntryId: message.id },
        tools: [],
      },
    };
    let streamedText = "";
    let streamedReasoning = "";
    let streamedUsage = false;
    let result: InferenceRunResult | undefined;
    let errorMessage: string | undefined;
    let errorCode: string | undefined;
    try {
      const inferenceResult = await this.callInference(model.provider, request, {
        signal: controller.signal,
        attachments: {
          read: async (attachmentId) => readAttachment(this.store.blobsDir, attachmentId, attachments.get(attachmentId)),
        },
        onEvent: (event) => {
          if (event.type === "usage") streamedUsage = true;
          this.onInferenceEvent(queue, event, (text) => { streamedText += text; }, (text) => { streamedReasoning += text; });
        },
      });
      result = inferenceResult;
      if (inferenceResult.error) {
        errorCode = inferenceResult.error.code;
        errorMessage = inferenceResult.error.message;
      } else if (inferenceResult.reason === "error") {
        errorCode = "inference_error";
        errorMessage = "The inference provider ended the run with an error.";
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      errorCode = controller.signal.aborted ? "cancelled" : "provider_error";
    }

    const text = streamedText || result?.text || "";
    const reasoning = streamedReasoning || result?.reasoning || "";
    if (!streamedText && result?.text) safeCallback(this.callbacks.get(queue.run_id), { type: "text_delta", text: result.text });
    if (!streamedReasoning && result?.reasoning) {
      safeCallback(this.callbacks.get(queue.run_id), { type: "reasoning_delta", text: result.reasoning });
    }
    if (!streamedUsage && result?.usage) safeCallback(this.callbacks.get(queue.run_id), { type: "usage", usage: result.usage });
    const outcome = controller.signal.aborted || result?.reason === "cancelled"
      ? "cancelled"
      : result?.reason === "error" || errorMessage
        ? "failed"
        : "completed";
    const outputParts: MessagePart[] = [];
    if (text) outputParts.push({ type: "text", text });
    if (reasoning) outputParts.push({ type: "reasoning", text: reasoning });
    if (outputParts.length > 0 || outcome === "completed") {
      this.store.insertMessage({
        sessionId: session.id,
        role: "assistant",
        kind: "internal",
        caller: this.context.name,
        ownerUserId: session.ownerUserId,
        runId: queue.run_id,
        parts: outputParts,
        aborted: outcome === "cancelled",
      });
    }
    const endedAt = nowIso();
    this.store.db.query(`
      UPDATE runs SET status = ?, outcome = ?, usage_json = ?, effort_used = ?, error_code = ?, error = ?, ended_at = ?
      WHERE id = ?
    `).run(
      outcome,
      outcome,
      result?.usage ? JSON.stringify(result.usage) : null,
      result?.effortUsed ?? null,
      errorCode ?? (result?.error ? result.error.code : null),
      errorMessage ?? null,
      endedAt,
      queue.run_id,
    );
    safeCallback(this.callbacks.get(queue.run_id), {
      type: "finish",
      outcome,
      ...(result?.effortUsed ? { effortUsed: result.effortUsed } : {}),
      ...(result?.structuredOutput === undefined ? {} : { structuredOutput: result.structuredOutput }),
      ...(result?.usage ? { usage: result.usage } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { error: errorMessage } : {}),
    });
    this.callbacks.delete(queue.run_id);
    if (this.activeRuns.get(session.id)?.runId === queue.run_id) this.activeRuns.delete(session.id);
  }

  private async callInference(provider: string, request: InferenceRunRequest, options: {
    signal: AbortSignal;
    attachments: { read: (attachmentId: string, signal: AbortSignal) => Promise<{ data: string; mimeType: string }> };
    onEvent: (event: InferenceStreamEvent) => void;
  }): Promise<InferenceRunResult> {
    return this.context.scopes.call("inference@1", provider, "run", request, options) as Promise<InferenceRunResult>;
  }

  private onInferenceEvent(
    queue: QueueRow,
    event: InferenceStreamEvent,
    addText: (text: string) => void,
    addReasoning: (text: string) => void,
  ): void {
    const callback = this.callbacks.get(queue.run_id);
    if (event.type === "text_delta") {
      addText(event.text);
      safeCallback(callback, event);
    } else if (event.type === "reasoning_delta") {
      addReasoning(event.text);
      safeCallback(callback, event);
    } else if (event.type === "usage") {
      safeCallback(callback, event);
    } else if (event.type === "tool_call_start") {
      safeCallback(callback, {
        type: "tool_call_start",
        callId: event.callId,
        toolName: event.name,
        mediation: event.mediation,
        input: event.input,
      });
    } else if (event.type === "tool_call_end") {
      safeCallback(callback, {
        type: "tool_call_end",
        callId: event.callId,
        toolName: event.name,
        mediation: event.mediation,
        result: event.result,
      });
    }
  }

  private finishQueuedRun(runId: string, outcome: "cancelled" | "failed", error: string, errorCode: string = outcome): void {
    const endedAt = nowIso();
    this.store.db.query(`
      UPDATE runs SET status = ?, outcome = ?, error_code = ?, error = ?, ended_at = ?
      WHERE id = ? AND status = 'queued'
    `).run(outcome, outcome, errorCode, error, endedAt, runId);
    safeCallback(this.callbacks.get(runId), {
      type: "finish",
      outcome,
      errorCode,
      error,
    });
    this.callbacks.delete(runId);
  }

  private failRun(runId: string, error: string, errorCode: string): void {
    const endedAt = nowIso();
    this.store.db.query(`
      UPDATE runs SET status = 'failed', outcome = 'failed', error_code = ?, error = ?, ended_at = ?
      WHERE id = ? AND status IN ('queued', 'running')
    `).run(errorCode, error, endedAt, runId);
    for (const [sessionId, active] of this.activeRuns) {
      if (active.runId === runId) this.activeRuns.delete(sessionId);
    }
    safeCallback(this.callbacks.get(runId), { type: "finish", outcome: "failed", errorCode, error });
    this.callbacks.delete(runId);
  }

  private clearStaleQueue(): void {
    const rows = this.store.db.query("SELECT run_id FROM queue").all() as Array<{ run_id: string }>;
    const transaction = this.store.db.transaction(() => {
      this.store.db.query(`
        UPDATE runs SET status = 'cancelled', outcome = 'cancelled', error_code = 'cancelled',
          error = 'Queued run cancelled during startup.', ended_at = ?
        WHERE status = 'queued' AND id IN (SELECT run_id FROM queue)
      `).run(nowIso());
      this.store.db.query("DELETE FROM queue").run();
    });
    transaction();
    for (const { run_id: runId } of rows) this.callbacks.delete(runId);
  }

  private hasQueuedRuns(sessionId: string): boolean {
    return Boolean(this.store.db.query("SELECT 1 FROM queue WHERE session_id = ? LIMIT 1").get(sessionId));
  }
}

function addUsage(target: TokenUsage, value: TokenUsage): void {
  target.inputTokens += value.inputTokens;
  target.outputTokens += value.outputTokens;
  for (const key of ["reasoningTokens", "cacheReadTokens", "cacheWriteTokens", "contextTokens"] as const) {
    if (value[key] !== undefined) target[key] = (target[key] ?? 0) + value[key]!;
  }
}

