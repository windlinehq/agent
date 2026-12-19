import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
  ApprovalMode,
  IconData,
  Message,
  MessagePart,
  ModelRef,
  Project,
  RunRecord,
  Session,
  SessionStatus,
  TokenUsage,
  ToolResult,
  UpdateProjectPatch,
} from "@windline/sdk-dev";

type ProjectRow = {
  id: string;
  name: string;
  workspace_dir: string;
  icon_json: string | null;
  default_model_json: string | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
};

type SessionRow = {
  id: string;
  project_id: string;
  title: string | null;
  status: SessionStatus;
  approval_mode: ApprovalMode;
  parent_session_id: string | null;
  parent_run_id: string | null;
  forked_from_json: string | null;
  model_json: string | null;
  owner_user_id: string;
  caller: string;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
};

type MessageRow = {
  id: string;
  session_id: string;
  seq: number;
  role: Message["role"];
  kind: Message["kind"];
  untrusted: number;
  caller: string;
  owner_user_id: string;
  trigger_owner_user_id: string | null;
  run_id: string | null;
  parts_json: string;
  interruption_json: string | null;
  aborted: number;
  reverted: number;
  created_at: string;
};

type RunRow = {
  id: string;
  session_id: string;
  parent_run_id: string | null;
  kind: RunRecord["kind"];
  inference_provider: string | null;
  model_json: string | null;
  owner_user_id: string;
  trigger_owner_user_id: string | null;
  trigger_id: string | null;
  grant_id: string | null;
  caller: string;
  untrusted: number;
  message_id: string | null;
  call_id: string | null;
  status: RunRecord["status"];
  outcome: RunRecord["outcome"] | null;
  tool_result_json: string | null;
  usage_json: string | null;
  effort_used: RunRecord["effortUsed"] | null;
  error_code: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
};

const schema = `
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -16000;
  PRAGMA mmap_size = 268435456;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    workspace_dir TEXT NOT NULL,
    icon_json TEXT,
    default_model_json TEXT,
    metadata_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
    parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    parent_run_id TEXT,
    approval_mode TEXT NOT NULL DEFAULT 'manual' CHECK (approval_mode IN ('manual', 'auto', 'bypass', 'restricted')),
    forked_from_json TEXT,
    model_json TEXT,
    owner_user_id TEXT NOT NULL,
    caller TEXT NOT NULL,
    metadata_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_project_created ON sessions(project_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS sessions_project_updated ON sessions(project_id, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_session_id);

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
    kind TEXT NOT NULL CHECK (kind IN ('user', 'internal', 'compaction')),
    untrusted INTEGER NOT NULL DEFAULT 0 CHECK (untrusted IN (0, 1)),
    caller TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    trigger_owner_user_id TEXT,
    run_id TEXT,
    parts_json TEXT NOT NULL,
    interruption_json TEXT,
    aborted INTEGER NOT NULL DEFAULT 0 CHECK (aborted IN (0, 1)),
    reverted INTEGER NOT NULL DEFAULT 0 CHECK (reverted IN (0, 1)),
    created_at TEXT NOT NULL,
    UNIQUE(session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS messages_session_seq ON messages(session_id, seq);
  CREATE INDEX IF NOT EXISTS messages_run ON messages(run_id);

  CREATE TABLE IF NOT EXISTS background_tools (
    intent_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    job_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    trigger_json TEXT,
    UNIQUE(provider, job_id)
  );

  CREATE TABLE IF NOT EXISTS message_metadata (
    message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    headers_json TEXT NOT NULL
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    message_id UNINDEXED,
    session_id UNINDEXED,
    project_id UNINDEXED,
    content,
    tokenize = 'unicode61'
  );

  CREATE TABLE IF NOT EXISTS compactions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    run_id TEXT,
    owner TEXT NOT NULL DEFAULT 'plugin' CHECK (owner IN ('plugin', 'harness')),
    provider TEXT,
    owner_plugin_id TEXT,
    covers_through_seq INTEGER NOT NULL,
    covers_through_message_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('auto', 'overflow', 'manual', 'provider')),
    summary TEXT,
    tokens_before INTEGER,
    tokens_after INTEGER,
    created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS compactions_dedupe
    ON compactions(session_id, run_id, covers_through_message_id);

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_run_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('turn', 'tool')),
    inference_provider TEXT,
    model_json TEXT,
    owner_user_id TEXT NOT NULL,
    trigger_owner_user_id TEXT,
    trigger_id TEXT,
    grant_id TEXT,
    caller TEXT NOT NULL,
    untrusted INTEGER NOT NULL DEFAULT 0 CHECK (untrusted IN (0, 1)),
    message_id TEXT,
    call_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'cancelled', 'failed')),
    outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed', 'cancelled', 'failed')),
    tool_result_json TEXT,
    usage_json TEXT,
    effort_used TEXT CHECK (effort_used IS NULL OR effort_used IN ('low', 'medium', 'high', 'xhigh', 'max')),
    error_code TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    ended_at TEXT
  );
  CREATE INDEX IF NOT EXISTS runs_session_created ON runs(session_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS runs_session_status ON runs(session_id, status, started_at DESC);
  CREATE INDEX IF NOT EXISTS runs_session_ended ON runs(session_id, ended_at DESC);

  CREATE TABLE IF NOT EXISTS queue (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('turn', 'tool')),
    message_id TEXT,
    payload_json TEXT NOT NULL,
    delivery TEXT NOT NULL CHECK (delivery IN ('queue', 'interrupt')),
    caller TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS queue_session_order ON queue(session_id, delivery, created_at, id);
`;

function parseJson<T>(value: string | null): T | undefined {
  return value === null ? undefined : JSON.parse(value) as T;
}

function encodeJson(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

export function newId(): string {
  return randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

export class AgentStore {
  readonly db: Database;
  readonly blobsDir: string;

  private constructor(dataDir: string, db: Database) {
    this.db = db;
    this.blobsDir = join(dataDir, "blobs");
  }

  static async open(dataDir: string): Promise<AgentStore> {
    await mkdir(dataDir, { recursive: true });
    const blobsDir = join(dataDir, "blobs");
    await mkdir(blobsDir, { recursive: true });
    const db = new Database(join(dataDir, "agent.sqlite"), { create: true });
    try {
      db.exec(schema);
      AgentStore.migrateCompactions(db);
      AgentStore.migrateSessions(db);
      if (!db.query("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'interruption_json'").get()) {
        db.exec("ALTER TABLE messages ADD COLUMN interruption_json TEXT");
      }
      if (!db.query("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'parent_run_id'").get()) {
        db.exec("ALTER TABLE runs ADD COLUMN parent_run_id TEXT");
      }
      if (!db.query("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'icon_json'").get()) {
        db.exec("ALTER TABLE projects ADD COLUMN icon_json TEXT");
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return new AgentStore(dataDir, db);
  }

  private static migrateCompactions(db: Database): void {
    const columns = db.query("PRAGMA table_info(compactions)").all() as { name: string; notnull: number }[];
    const names = new Set(columns.map((column) => column.name));
    const summary = columns.find((column) => column.name === "summary");
    const schemaCurrent = names.has("owner") && names.has("provider") && names.has("owner_plugin_id") && summary?.notnull === 0;

    const migrate = db.transaction(() => {
      if (!schemaCurrent) {
      db.exec("DROP INDEX IF EXISTS compactions_dedupe");
      db.exec(`
      CREATE TABLE compactions_migrating (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT,
        owner TEXT NOT NULL DEFAULT 'plugin' CHECK (owner IN ('plugin', 'harness')),
        provider TEXT,
        owner_plugin_id TEXT,
        covers_through_seq INTEGER NOT NULL,
        covers_through_message_id TEXT NOT NULL,
        trigger TEXT NOT NULL CHECK (trigger IN ('auto', 'overflow', 'manual', 'provider')),
        summary TEXT,
        tokens_before INTEGER,
        tokens_after INTEGER,
        created_at TEXT NOT NULL
      );
      `);
      const owner = names.has("owner") ? "owner" : "'plugin'";
      const provider = names.has("provider") ? "provider" : "NULL";
      const ownerPluginId = names.has("owner_plugin_id") ? "owner_plugin_id" : "NULL";
      db.exec(`INSERT INTO compactions_migrating (
      id, session_id, run_id, owner, provider, owner_plugin_id, covers_through_seq,
      covers_through_message_id, trigger, summary, tokens_before, tokens_after, created_at
    ) SELECT id, session_id, run_id, ${owner}, ${provider}, ${ownerPluginId}, covers_through_seq,
      covers_through_message_id, trigger, summary, tokens_before, tokens_after, created_at FROM compactions`);
      db.exec("DROP TABLE compactions");
      db.exec("ALTER TABLE compactions_migrating RENAME TO compactions");
      db.exec("CREATE UNIQUE INDEX compactions_dedupe ON compactions(session_id, run_id, covers_through_message_id)");
      }
      const rows = db.query("SELECT id, parts_json FROM messages WHERE kind = 'compaction'").all() as Array<{ id: string; parts_json: string }>;
      for (const row of rows) {
        let parts: unknown;
        try { parts = JSON.parse(row.parts_json); } catch { continue; }
        if (!Array.isArray(parts)) continue;
        let changed = false;
        const normalized = parts.map((part) => {
          if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "compaction" ||
              (part as { owner?: unknown }).owner !== undefined) return part;
          changed = true;
          return { ...part, owner: "plugin" };
        });
        if (changed) db.query("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify(normalized), row.id);
      }
    });
    migrate();
  }

  private static migrateSessions(db: Database): void {
    const columns = db.query("PRAGMA table_info(sessions)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "parent_run_id")) {
      db.exec("ALTER TABLE sessions ADD COLUMN parent_run_id TEXT");
    }
    if (!columns.some((column) => column.name === "approval_mode")) {
      db.exec("ALTER TABLE sessions ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'manual' CHECK (approval_mode IN ('manual', 'auto', 'bypass', 'restricted'))");
    }
  }

  close(): void {
    this.db.close();
  }

  getProject(id: string): Project | null {
    const row = this.db.query("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | null;
    return row ? this.projectFromRow(row) : null;
  }

  listProjects(): Project[] {
    const rows = this.db.query("SELECT * FROM projects ORDER BY created_at, id").all() as ProjectRow[];
    return rows.map((row) => this.projectFromRow(row));
  }

  createProject(input: Omit<Project, "createdAt" | "updatedAt">): Project {
    const now = nowIso();
    this.db.query(`
      INSERT INTO projects (id, name, workspace_dir, icon_json, default_model_json, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.name,
      resolve(input.workspaceDir),
      encodeJson(input.icon),
      encodeJson(input.defaultModel),
      encodeJson(input.metadata),
      now,
      now,
    );
    return this.getProject(input.id)!;
  }

  updateProject(id: string, patch: UpdateProjectPatch): Project {
    const current = this.getProject(id);
    if (!current) throw new Error(`Project ${JSON.stringify(id)} was not found.`);
    const updated = nowIso();
    this.db.query(`
      UPDATE projects
      SET name = ?, workspace_dir = ?, icon_json = ?, default_model_json = ?, metadata_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.name ?? current.name,
      patch.workspaceDir === undefined ? current.workspaceDir : resolve(patch.workspaceDir),
      encodeJson(patch.icon === undefined ? current.icon : patch.icon ?? undefined),
      encodeJson(patch.defaultModel === undefined ? current.defaultModel : patch.defaultModel),
      encodeJson(patch.metadata === undefined ? current.metadata : patch.metadata),
      updated,
      id,
    );
    return this.getProject(id)!;
  }

  deleteProject(id: string): void {
    const result = this.db.query(`
      DELETE FROM projects WHERE id = ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE project_id = ?)
    `).run(id, id);
    if (!result.changes && this.getProject(id)) throw new Error("Move or delete all sessions before deleting the project.");
  }

  getSession(id: string): Session | null {
    const row = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
    return row ? this.sessionFromRow(row) : null;
  }

  getSessionRow(id: string): SessionRow | null {
    return this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
  }

  listSessions(options: {
    ownerUserId?: string;
    projectId?: string;
    parentSessionId?: string;
    spawnedBy?: string;
    status?: SessionStatus;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): { sessions: Session[]; nextCursor?: { createdAt: string; id: string } } {
    const clauses: string[] = [];
    const values: Array<string | number> = [];
    if (options.ownerUserId !== undefined) {
      clauses.push("owner_user_id = ?");
      values.push(options.ownerUserId);
    }
    if (options.projectId !== undefined) {
      clauses.push("project_id = ?");
      values.push(options.projectId);
    }
    if (options.parentSessionId !== undefined) {
      clauses.push("parent_session_id = ?");
      values.push(options.parentSessionId);
    }
    if (options.spawnedBy !== undefined) {
      clauses.push("parent_run_id IS NOT NULL AND caller = ?");
      values.push(options.spawnedBy);
    }
    if (options.status !== undefined) {
      clauses.push("status = ?");
      values.push(options.status);
    }
    if (options.cursor !== undefined) {
      clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
      values.push(options.cursor.createdAt, options.cursor.createdAt, options.cursor.id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db.query(`
      SELECT * FROM sessions ${where} ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...values, options.limit + 1) as SessionRow[];
    const hasNext = rows.length > options.limit;
    const page = hasNext ? rows.slice(0, options.limit) : rows;
    const last = page.at(-1);
    return {
      sessions: page.map((row) => this.sessionFromRow(row)),
      ...(hasNext && last ? { nextCursor: { createdAt: last.created_at, id: last.id } } : {}),
    };
  }

  createSession(input: {
    approvalMode?: ApprovalMode;
    id: string;
    projectId: string;
    title?: string;
    model?: ModelRef;
    parentSessionId?: string;
    parentRunId?: string;
    forkedFrom?: { sessionId: string; upToMessageId: string };
    ownerUserId: string;
    caller: string;
    metadata?: Record<string, unknown>;
  }): Session {
    const now = nowIso();
    this.db.query(`
      INSERT INTO sessions (
        id, project_id, title, status, approval_mode, parent_session_id, parent_run_id, forked_from_json, model_json,
        owner_user_id, caller, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.projectId,
      input.title ?? null,
      input.approvalMode ?? "manual",
      input.parentSessionId ?? null,
      input.parentRunId ?? null,
      encodeJson(input.forkedFrom),
      encodeJson(input.model),
      input.ownerUserId,
      input.caller,
      encodeJson(input.metadata),
      now,
      now,
    );
    return this.getSession(input.id)!;
  }

  updateSession(id: string, patch: {
    parentSessionId?: string | null;
    approvalMode?: ApprovalMode;
    projectId?: string;
    title?: string;
    status?: SessionStatus;
    model?: ModelRef | null;
    metadata?: Record<string, unknown>;
  }): Session {
    const current = this.getSession(id);
    if (!current) throw new Error(`Session ${JSON.stringify(id)} was not found.`);
    const parent = patch.parentSessionId === undefined ? current.parentSessionId ?? null : patch.parentSessionId;
    this.db.query(`
      UPDATE sessions
      SET project_id = ?, title = ?, status = ?, approval_mode = ?, model_json = ?, metadata_json = ?,
          parent_run_id = CASE WHEN parent_session_id IS ? THEN parent_run_id ELSE NULL END,
          parent_session_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.projectId ?? current.projectId,
      patch.title === undefined ? current.title ?? null : patch.title,
      patch.status ?? current.status,
      patch.approvalMode ?? current.approvalMode ?? "manual",
      encodeJson(patch.model === undefined ? current.model : patch.model ?? undefined),
      encodeJson(patch.metadata === undefined ? current.metadata : patch.metadata),
      parent, parent,
      nowIso(),
      id,
    );
    return this.getSession(id)!;
  }

  setGeneratedTitle(session: Session, messageId: string, title: string): boolean {
    // Keep a rename, archive or rewind made while the request was in flight.
    return this.db.query(`
      UPDATE sessions SET title = ?, updated_at = ?
      WHERE id = ? AND title IS ? AND status = 'active'
        AND EXISTS (SELECT 1 FROM messages WHERE id = ? AND session_id = sessions.id AND reverted = 0)
    `).run(title, nowIso(), session.id, session.title ?? null, messageId).changes === 1;
  }

  deleteSession(id: string): void {
    this.db.query("DELETE FROM sessions WHERE id = ?").run(id);
    this.db.query("DELETE FROM messages_fts WHERE session_id = ?").run(id);
  }

  getMessages(sessionId: string, options: {
    afterSeq?: number;
    beforeSeq?: number;
    limit: number;
    includeReverted: boolean;
  }): Message[] {
    const clauses = ["session_id = ?"];
    const values: Array<string | number> = [sessionId];
    if (options.afterSeq !== undefined) {
      clauses.push("seq > ?");
      values.push(options.afterSeq);
    }
    if (options.beforeSeq !== undefined) {
      clauses.push("seq < ?");
      values.push(options.beforeSeq);
    }
    if (!options.includeReverted) clauses.push("reverted = 0");
    // Tail-first paging when beforeSeq is provided without afterSeq: fetch the newest `limit` rows in O(log N), then return ascending.
    if (options.beforeSeq !== undefined && options.afterSeq === undefined) {
      const rows = this.db.query(`
        SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY seq DESC LIMIT ?
      `).all(...values, options.limit) as MessageRow[];
      rows.reverse();
      return rows.map((row) => this.messageFromRow(row));
    }
    const rows = this.db.query(`
      SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY seq LIMIT ?
    `).all(...values, options.limit) as MessageRow[];
    return rows.map((row) => this.messageFromRow(row));
  }

  getMessageRow(id: string, sessionId: string): MessageRow | null {
    return this.db.query("SELECT * FROM messages WHERE id = ? AND session_id = ?").get(id, sessionId) as MessageRow | null;
  }

  getMessage(id: string, sessionId: string): Message | null {
    const row = this.getMessageRow(id, sessionId);
    return row ? this.messageFromRow(row) : null;
  }

  getLastTurnRun(sessionId: string): RunRecord | null {
    const row = this.db.query(`
      SELECT id, session_id, parent_run_id, kind, inference_provider, model_json, owner_user_id, trigger_owner_user_id,
        trigger_id, grant_id, caller, untrusted, message_id, call_id, status, outcome, usage_json,
        effort_used, error_code, error, created_at, started_at, ended_at
      FROM runs WHERE session_id = ? AND kind = 'turn' ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(sessionId) as Omit<RunRow, "tool_result_json"> | null;
    if (!row) return null;
    return decodeRunRow({ ...row, tool_result_json: null }, { includeToolResult: false });
  }

  setMessageHeaders(messageId: string, headers: Record<string, string>): void {
    this.db.query(`
      INSERT INTO message_metadata (message_id, headers_json) VALUES (?, ?)
      ON CONFLICT(message_id) DO UPDATE SET headers_json = excluded.headers_json
    `).run(messageId, JSON.stringify(headers));
  }

  getMessageHeaders(messageId: string): Record<string, string> | undefined {
    const row = this.db.query("SELECT headers_json FROM message_metadata WHERE message_id = ?")
      .get(messageId) as { headers_json: string } | null;
    return row ? JSON.parse(row.headers_json) as Record<string, string> : undefined;
  }

  insertMessage(input: {
    id?: string;
    sessionId: string;
    role: Message["role"];
    kind: Message["kind"];
    untrusted?: boolean;
    caller: string;
    ownerUserId: string;
    triggerOwnerUserId?: string;
    runId?: string;
    parts: MessagePart[];
    interruption?: Message["interruption"];
    aborted?: boolean;
    createdAt?: string;
  }): Message {
    const session = this.getSession(input.sessionId);
    if (!session) throw new Error(`Session ${JSON.stringify(input.sessionId)} was not found.`);
    const id = input.id ?? newId();
    const seqRow = this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE session_id = ?")
      .get(input.sessionId) as { seq: number };
    const seq = seqRow.seq;
    const createdAt = input.createdAt ?? nowIso();
    this.db.query(`
      INSERT INTO messages (
        id, session_id, seq, role, kind, untrusted, caller, owner_user_id,
        trigger_owner_user_id, run_id, parts_json, interruption_json, aborted, reverted, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(
      id,
      input.sessionId,
      seq,
      input.role,
      input.kind,
      input.untrusted ? 1 : 0,
      input.caller,
      input.ownerUserId,
      input.triggerOwnerUserId ?? null,
      input.runId ?? null,
      JSON.stringify(input.parts),
      encodeJson(input.interruption),
      input.aborted ? 1 : 0,
      createdAt,
    );
    this.indexMessage(id, input.sessionId, session.projectId, input.parts);
    const row = this.getMessageRow(id, input.sessionId);
    if (!row) throw new Error("Message insert did not produce a row.");
    return this.messageFromRow(row);
  }

  updateMessageParts(id: string, sessionId: string, parts: MessagePart[], aborted: boolean): void {
    this.db.query("UPDATE messages SET parts_json = ?, aborted = ? WHERE id = ? AND session_id = ?")
      .run(JSON.stringify(parts), aborted ? 1 : 0, id, sessionId);
    const session = this.getSession(sessionId);
    if (!session) return;
    this.db.query("DELETE FROM messages_fts WHERE message_id = ?").run(id);
    this.indexMessage(id, sessionId, session.projectId, parts);
  }

  reindexMessage(id: string, sessionId: string, parts: MessagePart[]): void {
    const session = this.getSession(sessionId);
    if (!session) return;
    this.db.query("DELETE FROM messages_fts WHERE message_id = ?").run(id);
    this.indexMessage(id, sessionId, session.projectId, parts);
  }

  setReverted(sessionId: string, targetSeq: number): string[] {
    const rows = this.db.query(`
      SELECT id FROM messages WHERE session_id = ? AND seq > ? AND reverted = 0 ORDER BY seq
    `).all(sessionId, targetSeq) as Array<{ id: string }>;
    this.db.query("UPDATE messages SET reverted = 1 WHERE session_id = ? AND seq > ?")
      .run(sessionId, targetSeq);
    for (const { id } of rows) this.db.query("DELETE FROM messages_fts WHERE message_id = ?").run(id);
    return rows.map(({ id }) => id);
  }

  findMessages(text: string, options: { sessionId?: string; projectId?: string; sessionIds?: string[]; limit: number }): Array<{
    sessionId: string;
    messageId: string;
    seq: number;
    snippet: string;
  }> {
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    const match = words.map((word) => `"${word.replaceAll('"', '""')}"`).join(" AND ");
    const clauses = ["messages_fts MATCH ?", "m.reverted = 0"];
    const values: Array<string | number> = [match];
    if (options.sessionId !== undefined) {
      clauses.push("f.session_id = ?");
      values.push(options.sessionId);
    }
    if (options.projectId !== undefined) {
      clauses.push("s.project_id = ?");
      values.push(options.projectId);
    }
    if (options.sessionIds !== undefined) {
      if (options.sessionIds.length === 0) return [];
      clauses.push(`f.session_id IN (${options.sessionIds.map(() => "?").join(", ")})`);
      values.push(...options.sessionIds);
    }
    const rows = this.db.query(`
      SELECT f.session_id AS sessionId, f.message_id AS messageId, m.seq AS seq,
        snippet(messages_fts, 3, '', '', '…', 20) AS snippet
      FROM messages_fts AS f
      JOIN messages AS m ON m.id = f.message_id
      JOIN sessions AS s ON s.id = m.session_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY rank, m.created_at DESC
      LIMIT ?
    `).all(...values, options.limit) as Array<{ sessionId: string; messageId: string; seq: number; snippet: string }>;
    return rows;
  }

  private indexMessage(id: string, sessionId: string, projectId: string, parts: MessagePart[]): void {
    const content = parts.flatMap((part) => {
      if (part.type === "text" || part.type === "reasoning" || part.type === "notice") return [part.text];
      if (part.type === "tool_result") return part.content.filter((item) => item.type === "text").map((item) => item.text);
      if (part.type === "compaction") return [part.summary];
      return [];
    }).join("\n");
    this.db.query(`
      INSERT INTO messages_fts (message_id, session_id, project_id, content) VALUES (?, ?, ?, ?)
    `).run(id, sessionId, projectId, content);
  }

  private projectFromRow(row: ProjectRow): Project {
    const icon = parseJson<IconData>(row.icon_json);
    const defaultModel = parseJson<ModelRef>(row.default_model_json);
    const metadata = parseJson<Record<string, unknown>>(row.metadata_json);
    return {
      id: row.id,
      name: row.name,
      workspaceDir: row.workspace_dir,
      ...(icon ? { icon } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(metadata ? { metadata } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private sessionFromRow(row: SessionRow): Session {
    const forkedFrom = parseJson<Session["forkedFrom"]>(row.forked_from_json);
    const model = parseJson<ModelRef>(row.model_json);
    const metadata = parseJson<Record<string, unknown>>(row.metadata_json);
    return {
      id: row.id,
      projectId: row.project_id,
      ...(row.title === null ? {} : { title: row.title }),
      status: row.status,
      approvalMode: row.approval_mode,
      ...(row.parent_session_id === null ? {} : { parentSessionId: row.parent_session_id }),
      ...(row.parent_run_id === null ? {} : { parentRunId: row.parent_run_id }),
      ...(forkedFrom ? { forkedFrom } : {}),
      ...(model ? { model } : {}),
      ownerUserId: row.owner_user_id,
      caller: row.caller,
      ...(metadata ? { metadata } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private messageFromRow(row: MessageRow): Message {
    const parts = (JSON.parse(row.parts_json) as MessagePart[]).map((part) =>
      part.type === "compaction" ? { ...part, owner: part.owner ?? "plugin" } : part,
    );
    return {
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      role: row.role,
      kind: row.kind,
      ...(row.untrusted ? { untrusted: true } : {}),
      caller: row.caller,
      ownerUserId: row.owner_user_id,
      ...(row.trigger_owner_user_id === null ? {} : { triggerOwnerUserId: row.trigger_owner_user_id }),
      ...(row.run_id === null ? {} : { runId: row.run_id }),
      parts,
      ...(row.interruption_json && { interruption: JSON.parse(row.interruption_json) }),
      ...(row.aborted ? { aborted: true } : {}),
      createdAt: row.created_at,
    };
  }
}

export function decodeRunRow(row: RunRow, options?: { includeToolResult?: boolean }): RunRecord {
  const usage = parseJson<TokenUsage>(row.usage_json);
  const toolResult = options?.includeToolResult === false ? undefined : parseJson<ToolResult>(row.tool_result_json);
  return {
    runId: row.id,
    sessionId: row.session_id,
    kind: row.kind,
    status: row.status,
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    ownerUserId: row.owner_user_id,
    ...(row.trigger_owner_user_id === null ? {} : { triggerOwnerUserId: row.trigger_owner_user_id }),
    ...(row.trigger_id === null ? {} : { triggerId: row.trigger_id }),
    ...(row.grant_id === null ? {} : { grantId: row.grant_id }),
    caller: row.caller,
    ...(row.untrusted ? { untrusted: true } : {}),
    ...(row.message_id === null ? {} : { messageId: row.message_id }),
    ...(row.call_id === null ? {} : { callId: row.call_id }),
    ...(toolResult ? { toolResult } : {}),
    ...(usage ? { usage } : {}),
    ...(row.effort_used === null ? {} : { effortUsed: row.effort_used }),
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    ...(row.error === null ? {} : { error: row.error }),
    createdAt: row.created_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
  };
}

export function getRunRow(db: Database, runId: string): RunRow | null {
  return db.query("SELECT * FROM runs WHERE id = ?").get(runId) as RunRow | null;
}

type AttachmentInput = { data: string; mimeType: string; name?: string };

function validateAttachment(input: AttachmentInput) {
  if (typeof input.data !== "string" || input.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input.data)) {
    throw new TypeError("File data must be valid base64.");
  }
  if (typeof input.mimeType !== "string" || input.mimeType.length === 0) {
    throw new TypeError("File mimeType must be a non-empty string.");
  }
}

export async function writeToolAttachments(blobsDir: string, values: unknown, signal: AbortSignal) {
  if (!Array.isArray(values) || values.length > 10) throw new TypeError("Expected up to 10 attachments.");
  let remaining = 50 * 1024 * 1024;
  const inputs: AttachmentInput[] = [];
  for (const value of values) {
    if (!value || typeof value.name !== "string" || !value.name.trim() || value.name.length > 1024 ||
        /[\\/\x00-\x1f\x7f]/.test(value.name) || typeof value.mimeType !== "string" ||
        value.mimeType.length > 256 || /[\x00-\x1f\x7f]/.test(value.mimeType)) {
      throw new TypeError("Invalid attachment name or MIME type.");
    }
    const { name, mimeType, data } = value;
    if (typeof data !== "string") throw new TypeError("Expected base64 attachment data.");
    remaining -= Buffer.byteLength(data, "base64");
    if (remaining < 0) {
      throw new TypeError("Attachments exceed 50 MiB in total.");
    }
    const input = { name, mimeType, data };
    validateAttachment(input);
    inputs.push(input);
  }
  const parts = [];
  for (const input of inputs) {
    signal.throwIfAborted();
    parts.push(await storeAttachment(blobsDir, input));
  }
  return parts;
}

export async function writeAttachment(blobsDir: string, input: AttachmentInput) {
  validateAttachment(input);
  return storeAttachment(blobsDir, input);
}

async function storeAttachment(
  blobsDir: string,
  input: AttachmentInput,
): Promise<Extract<MessagePart, { type: "file" }>> {
  const bytes = Buffer.from(input.data, "base64");
  const blobId = createHash("sha256").update(bytes).digest("hex");
  const path = join(blobsDir, blobId);
  try {
    const existing = await Bun.file(path).exists();
    if (!existing) {
      const temporary = join(blobsDir, `.${blobId}.${randomUUID()}.tmp`);
      await writeFile(temporary, bytes, { flag: "wx" });
      await rename(temporary, path).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
  } catch (error) {
    throw new Error(`Could not store attachment: ${(error as Error).message}`);
  }
  return {
    type: "file",
    blobId,
    mimeType: input.mimeType,
    ...(input.name === undefined ? {} : { name: input.name }),
    sizeBytes: bytes.byteLength,
  };
}

export async function readAttachment(
  blobsDir: string,
  attachmentId: string,
  mimeType = "application/octet-stream",
): Promise<{ data: string; mimeType: string }> {
  if (!/^[a-f0-9]{64}$/.test(attachmentId)) throw new Error("Invalid attachment id.");
  const path = join(blobsDir, attachmentId);
  return { data: Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64"), mimeType };
}
