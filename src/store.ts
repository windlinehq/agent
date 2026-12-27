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
  SendMessageResult,
  Session,
  SessionStatus,
  TokenUsage,
  ToolResult,
  UpdateProjectPatch,
} from "@windline/sdk";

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
  steer: number;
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
  CREATE INDEX IF NOT EXISTS sessions_created ON sessions(created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS sessions_project_created ON sessions(project_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS sessions_project_updated ON sessions(project_id, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_session_id);
  CREATE INDEX IF NOT EXISTS sessions_parent_created ON sessions(parent_session_id, created_at DESC, id DESC);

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
    steer INTEGER NOT NULL DEFAULT 0,
    aborted INTEGER NOT NULL DEFAULT 0 CHECK (aborted IN (0, 1)),
    reverted INTEGER NOT NULL DEFAULT 0 CHECK (reverted IN (0, 1)),
    created_at TEXT NOT NULL,
    UNIQUE(session_id, seq)
  );
  CREATE INDEX IF NOT EXISTS messages_run ON messages(run_id);
  CREATE INDEX IF NOT EXISTS messages_session_active_seq ON messages(session_id, seq) WHERE reverted = 0;
  CREATE INDEX IF NOT EXISTS messages_session_compaction ON messages(session_id, seq) WHERE reverted = 0 AND kind = 'compaction';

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

  CREATE TABLE IF NOT EXISTS message_receipts (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    caller TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    receipt_json TEXT NOT NULL,
    PRIMARY KEY (session_id, caller, idempotency_key)
  ) WITHOUT ROWID;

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
  CREATE INDEX IF NOT EXISTS runs_session_kind_created ON runs(session_id, kind, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS runs_session_kind_outcome_ended ON runs(session_id, kind, outcome, ended_at);
  CREATE INDEX IF NOT EXISTS runs_session_status ON runs(session_id, status, started_at DESC);
  CREATE INDEX IF NOT EXISTS runs_session_ended ON runs(session_id, ended_at DESC);
  CREATE INDEX IF NOT EXISTS runs_session_rowid ON runs(session_id);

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

const SCHEMA_VERSION = 1;

export function extractSearchText(parts: MessagePart[]): string {
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.type === "text" || part.type === "reasoning" || part.type === "notice") {
      out.push(part.text);
    } else if (part.type === "tool_result") {
      for (let j = 0; j < part.content.length; j++) {
        const item = part.content[j]!;
        if (item.type === "text") out.push(item.text);
      }
    } else if (part.type === "compaction") {
      out.push(part.summary ?? "");
    }
  }
  return out.join("\n");
}

function normalizeMessageParts(parts: MessagePart[]): MessagePart[] {
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.type === "compaction" && !part.owner) {
      return parts.map((item) => item.type === "compaction" ? { ...item, owner: item.owner ?? "plugin" } : item);
    }
  }
  return parts;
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
      const userVersion = (db.query("PRAGMA user_version").get() as { user_version: number } | null)?.user_version ?? 0;
      if (userVersion < SCHEMA_VERSION) {
        AgentStore.migrateCompactions(db);
        db.exec("DROP INDEX IF EXISTS messages_session_seq");
        AgentStore.migrateFtsRowids(db);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
      AgentStore.migrateSessions(db);
      if (!db.query("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'interruption_json'").get()) {
        db.exec("ALTER TABLE messages ADD COLUMN interruption_json TEXT");
      }
      if (!db.query("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'steer'").get()) {
        db.exec("ALTER TABLE messages ADD COLUMN steer INTEGER NOT NULL DEFAULT 0");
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

  private static migrateFtsRowids(db: Database): void {
    const hasMessages = db.query("SELECT 1 FROM messages WHERE reverted = 0 LIMIT 1").get();
    if (!hasMessages) {
      db.exec("DELETE FROM messages_fts");
      return;
    }
    db.transaction(() => {
      db.exec("DELETE FROM messages_fts");
      const rows = db.query(`
        SELECT m.rowid AS rowid, m.id, m.session_id, s.project_id, m.parts_json
        FROM messages AS m
        JOIN sessions AS s ON s.id = m.session_id
        WHERE m.reverted = 0
      `).all() as Array<{ rowid: number; id: string; session_id: string; project_id: string; parts_json: string }>;
      const insertFts = db.query(
        "INSERT INTO messages_fts (rowid, message_id, session_id, project_id, content) VALUES (?, ?, ?, ?, ?)",
      );
      for (const row of rows) {
        let parts: MessagePart[];
        try { parts = JSON.parse(row.parts_json) as MessagePart[]; } catch { continue; }
        insertFts.run(row.rowid, row.id, row.session_id, row.project_id, extractSearchText(parts));
      }
    })();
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
    const workspaceDir = resolve(input.workspaceDir);
    this.db.query(`
      INSERT INTO projects (id, name, workspace_dir, icon_json, default_model_json, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.name,
      workspaceDir,
      encodeJson(input.icon),
      encodeJson(input.defaultModel),
      encodeJson(input.metadata),
      now,
      now,
    );
    return {
      id: input.id,
      name: input.name,
      workspaceDir,
      ...(input.icon ? { icon: input.icon } : {}),
      ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: now,
      updatedAt: now,
    };
  }

  updateProject(id: string, patch: UpdateProjectPatch): Project {
    const current = this.getProject(id);
    if (!current) throw new Error(`Project ${JSON.stringify(id)} was not found.`);
    const updated = nowIso();
    const name = patch.name ?? current.name;
    const workspaceDir = patch.workspaceDir === undefined ? current.workspaceDir : resolve(patch.workspaceDir);
    const icon = patch.icon === undefined ? current.icon : patch.icon ?? undefined;
    const defaultModel = patch.defaultModel === undefined ? current.defaultModel : patch.defaultModel ?? undefined;
    const metadata = patch.metadata === undefined ? current.metadata : patch.metadata;
    this.db.query(`
      UPDATE projects
      SET name = ?, workspace_dir = ?, icon_json = ?, default_model_json = ?, metadata_json = ?, updated_at = ?
      WHERE id = ?
    `).run(
      name,
      workspaceDir,
      encodeJson(icon),
      encodeJson(patch.defaultModel === undefined ? current.defaultModel : patch.defaultModel),
      encodeJson(metadata),
      updated,
      id,
    );
    return {
      id: current.id,
      name,
      workspaceDir,
      ...(icon ? { icon } : {}),
      ...(defaultModel ? { defaultModel } : {}),
      ...(metadata ? { metadata } : {}),
      createdAt: current.createdAt,
      updatedAt: updated,
    };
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
      clauses.push("(created_at, id) < (?, ?)");
      values.push(options.cursor.createdAt, options.cursor.id);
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
    const approvalMode = input.approvalMode ?? "manual";
    this.db.query(`
      INSERT INTO sessions (
        id, project_id, title, status, approval_mode, parent_session_id, parent_run_id, forked_from_json, model_json,
        owner_user_id, caller, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.projectId,
      input.title ?? null,
      approvalMode,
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
    return {
      id: input.id,
      projectId: input.projectId,
      ...(input.title === undefined ? {} : { title: input.title }),
      status: "active",
      approvalMode,
      ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
      ...(input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }),
      ...(input.forkedFrom ? { forkedFrom: input.forkedFrom } : {}),
      ...(input.model ? { model: input.model } : {}),
      ownerUserId: input.ownerUserId,
      caller: input.caller,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt: now,
      updatedAt: now,
    };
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
    const projectId = patch.projectId ?? current.projectId;
    const title = patch.title === undefined ? current.title : patch.title;
    const status = patch.status ?? current.status;
    const approvalMode = patch.approvalMode ?? current.approvalMode ?? "manual";
    const model = patch.model === undefined ? current.model : patch.model ?? undefined;
    const metadata = patch.metadata === undefined ? current.metadata : patch.metadata;
    const parentRunId = parent === (current.parentSessionId ?? null) ? current.parentRunId : undefined;
    const updatedAt = nowIso();
    this.db.query(`
      UPDATE sessions
      SET project_id = ?, title = ?, status = ?, approval_mode = ?, model_json = ?, metadata_json = ?,
          parent_run_id = CASE WHEN parent_session_id IS ? THEN parent_run_id ELSE NULL END,
          parent_session_id = ?, updated_at = ?
      WHERE id = ?
    `).run(
      projectId,
      title ?? null,
      status,
      approvalMode,
      encodeJson(model),
      encodeJson(metadata),
      parent, parent,
      updatedAt,
      id,
    );
    return {
      id: current.id,
      projectId,
      ...(title === undefined ? {} : { title }),
      status,
      approvalMode,
      ...(parent === null ? {} : { parentSessionId: parent }),
      ...(parentRunId === undefined ? {} : { parentRunId }),
      ...(current.forkedFrom ? { forkedFrom: current.forkedFrom } : {}),
      ...(model ? { model } : {}),
      ownerUserId: current.ownerUserId,
      caller: current.caller,
      ...(metadata ? { metadata } : {}),
      createdAt: current.createdAt,
      updatedAt,
    };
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
    this.db.transaction(() => {
      this.db.query("DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE session_id = ?)").run(id);
      this.db.query("DELETE FROM sessions WHERE id = ?").run(id);
    })();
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

  getMessageReceipt(sessionId: string, caller: string, key: string): SendMessageResult | undefined {
    const row = this.db.query(`
      SELECT receipt_json FROM message_receipts WHERE session_id = ? AND caller = ? AND idempotency_key = ?
    `).get(sessionId, caller, key) as { receipt_json: string } | null;
    return row ? JSON.parse(row.receipt_json) as SendMessageResult : undefined;
  }

  insertMessageReceipt(sessionId: string, caller: string, key: string, receipt: SendMessageResult): void {
    this.db.query(`
      INSERT INTO message_receipts (session_id, caller, idempotency_key, receipt_json) VALUES (?, ?, ?, ?)
    `).run(sessionId, caller, key, JSON.stringify(receipt));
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
    projectId?: string;
    seq?: number;
    role: Message["role"];
    kind: Message["kind"];
    untrusted?: boolean;
    caller: string;
    ownerUserId: string;
    backgroundOwnerUserId?: string;
    runId?: string;
    parts: MessagePart[];
    ftsContent?: string;
    interruption?: Message["interruption"];
    steer?: boolean;
    aborted?: boolean;
    createdAt?: string;
  }): Message {
    return this.db.transaction(() => {
      let projectId = input.projectId;
      if (projectId === undefined) {
        const session = this.db.query("SELECT project_id FROM sessions WHERE id = ?").get(input.sessionId) as { project_id: string } | null;
        if (!session) throw new Error(`Session ${JSON.stringify(input.sessionId)} was not found.`);
        projectId = session.project_id;
      }
      const id = input.id ?? newId();
      const seq = input.seq ?? (this.db.query("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM messages WHERE session_id = ?")
        .get(input.sessionId) as { seq: number }).seq;
      const createdAt = input.createdAt ?? nowIso();
      const result = this.db.query(`
        INSERT INTO messages (
          id, session_id, seq, role, kind, untrusted, caller, owner_user_id,
          trigger_owner_user_id, run_id, parts_json, interruption_json, steer, aborted, reverted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        id,
        input.sessionId,
        seq,
        input.role,
        input.kind,
        input.untrusted ? 1 : 0,
        input.caller,
        input.ownerUserId,
        input.backgroundOwnerUserId ?? null,
        input.runId ?? null,
        JSON.stringify(input.parts),
        encodeJson(input.interruption),
        input.steer ? 1 : 0,
        input.aborted ? 1 : 0,
        createdAt,
      );
      const rowid = Number(result.lastInsertRowid);
      this.indexMessageRow(rowid, id, input.sessionId, projectId, input.ftsContent ?? extractSearchText(input.parts));
      return {
        id,
        sessionId: input.sessionId,
        seq,
        role: input.role,
        kind: input.kind,
        ...(input.untrusted ? { untrusted: true } : {}),
        caller: input.caller,
        ownerUserId: input.ownerUserId,
        ...(input.backgroundOwnerUserId ? { backgroundOwnerUserId: input.backgroundOwnerUserId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        parts: normalizeMessageParts(input.parts),
        ...(input.interruption ? { interruption: input.interruption } : {}),
        ...(input.steer ? { steer: true } : {}),
        ...(input.aborted ? { aborted: true } : {}),
        createdAt,
      };
    })();
  }

  updateMessageParts(id: string, sessionId: string, parts: MessagePart[], aborted: boolean): void {
    this.db.transaction(() => {
      const row = this.db.query(`
        SELECT m.rowid AS rowid, m.reverted AS reverted, s.project_id AS project_id
        FROM messages AS m
        JOIN sessions AS s ON s.id = m.session_id
        WHERE m.id = ? AND m.session_id = ?
      `).get(id, sessionId) as { rowid: number; reverted: number; project_id: string } | null;
      if (!row) return;
      this.db.query("UPDATE messages SET parts_json = ?, aborted = ? WHERE rowid = ?")
        .run(JSON.stringify(parts), aborted ? 1 : 0, row.rowid);
      this.db.query("DELETE FROM messages_fts WHERE rowid = ?").run(row.rowid);
      if (!row.reverted) this.indexMessageRow(row.rowid, id, sessionId, row.project_id, extractSearchText(parts));
    })();
  }

  reindexMessage(id: string, sessionId: string, parts: MessagePart[]): void {
    this.db.transaction(() => {
      const row = this.db.query(`
        SELECT m.rowid AS rowid, m.reverted AS reverted, s.project_id AS project_id
        FROM messages AS m
        JOIN sessions AS s ON s.id = m.session_id
        WHERE m.id = ? AND m.session_id = ?
      `).get(id, sessionId) as { rowid: number; reverted: number; project_id: string } | null;
      if (!row) return;
      this.db.query("DELETE FROM messages_fts WHERE rowid = ?").run(row.rowid);
      if (!row.reverted) this.indexMessageRow(row.rowid, id, sessionId, row.project_id, extractSearchText(parts));
    })();
  }

  setReverted(sessionId: string, targetSeq: number): string[] {
    return this.db.transaction(() => {
      const rows = this.db.query(`
        SELECT rowid, id FROM messages WHERE session_id = ? AND seq > ? AND reverted = 0 ORDER BY seq
      `).all(sessionId, targetSeq) as Array<{ rowid: number; id: string }>;
      if (rows.length === 0) return [];
      this.db.query("UPDATE messages SET reverted = 1 WHERE session_id = ? AND seq > ? AND reverted = 0")
        .run(sessionId, targetSeq);
      const deleteFts = this.db.query("DELETE FROM messages_fts WHERE rowid = ?");
      for (const { rowid } of rows) deleteFts.run(rowid);
      return rows.map(({ id }) => id);
    })();
  }

  static buildFtsQuery(text: string): string | null {
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) return null;
    return words.map((word) => `"${word.replaceAll('"', '""')}"`).join(" AND ");
  }

  findMessagesChunk(match: string, options: {
    sessionId?: string;
    projectId?: string;
    limit: number;
    offset: number;
  }): Array<{
    sessionId: string;
    messageId: string;
    seq: number;
    snippet: string;
    ownerUserId: string;
  }> {
    if (options.sessionId !== undefined && options.projectId !== undefined) {
      return this.db.query(`
        SELECT f.session_id AS sessionId, f.message_id AS messageId, m.seq AS seq,
          snippet(messages_fts, 3, '', '', '…', 20) AS snippet, s.owner_user_id AS ownerUserId
        FROM messages_fts AS f
        JOIN messages AS m ON m.rowid = f.rowid
        JOIN sessions AS s ON s.id = m.session_id
        WHERE messages_fts MATCH ? AND m.reverted = 0 AND f.session_id = ? AND s.project_id = ?
        ORDER BY rank, m.created_at DESC
        LIMIT ? OFFSET ?
      `).all(match, options.sessionId, options.projectId, options.limit, options.offset) as Array<{
        sessionId: string; messageId: string; seq: number; snippet: string; ownerUserId: string;
      }>;
    }
    if (options.sessionId !== undefined) {
      return this.db.query(`
        SELECT f.session_id AS sessionId, f.message_id AS messageId, m.seq AS seq,
          snippet(messages_fts, 3, '', '', '…', 20) AS snippet, s.owner_user_id AS ownerUserId
        FROM messages_fts AS f
        JOIN messages AS m ON m.rowid = f.rowid
        JOIN sessions AS s ON s.id = m.session_id
        WHERE messages_fts MATCH ? AND m.reverted = 0 AND f.session_id = ?
        ORDER BY rank, m.created_at DESC
        LIMIT ? OFFSET ?
      `).all(match, options.sessionId, options.limit, options.offset) as Array<{
        sessionId: string; messageId: string; seq: number; snippet: string; ownerUserId: string;
      }>;
    }
    if (options.projectId !== undefined) {
      return this.db.query(`
        SELECT f.session_id AS sessionId, f.message_id AS messageId, m.seq AS seq,
          snippet(messages_fts, 3, '', '', '…', 20) AS snippet, s.owner_user_id AS ownerUserId
        FROM messages_fts AS f
        JOIN messages AS m ON m.rowid = f.rowid
        JOIN sessions AS s ON s.id = m.session_id
        WHERE messages_fts MATCH ? AND m.reverted = 0 AND s.project_id = ?
        ORDER BY rank, m.created_at DESC
        LIMIT ? OFFSET ?
      `).all(match, options.projectId, options.limit, options.offset) as Array<{
        sessionId: string; messageId: string; seq: number; snippet: string; ownerUserId: string;
      }>;
    }
    return this.db.query(`
      SELECT f.session_id AS sessionId, f.message_id AS messageId, m.seq AS seq,
        snippet(messages_fts, 3, '', '', '…', 20) AS snippet, s.owner_user_id AS ownerUserId
      FROM messages_fts AS f
      JOIN messages AS m ON m.rowid = f.rowid
      JOIN sessions AS s ON s.id = m.session_id
      WHERE messages_fts MATCH ? AND m.reverted = 0
      ORDER BY rank, m.created_at DESC
      LIMIT ? OFFSET ?
    `).all(match, options.limit, options.offset) as Array<{
      sessionId: string; messageId: string; seq: number; snippet: string; ownerUserId: string;
    }>;
  }

  private indexMessageRow(rowid: number, id: string, sessionId: string, projectId: string, content: string): void {
    this.db.query(`
      INSERT INTO messages_fts (rowid, message_id, session_id, project_id, content) VALUES (?, ?, ?, ?, ?)
    `).run(rowid, id, sessionId, projectId, content);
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
    const parts = normalizeMessageParts(JSON.parse(row.parts_json) as MessagePart[]);
    return {
      id: row.id,
      sessionId: row.session_id,
      seq: row.seq,
      role: row.role,
      kind: row.kind,
      ...(row.untrusted ? { untrusted: true } : {}),
      caller: row.caller,
      ownerUserId: row.owner_user_id,
      ...(row.trigger_owner_user_id === null ? {} : { backgroundOwnerUserId: row.trigger_owner_user_id }),
      ...(row.run_id === null ? {} : { runId: row.run_id }),
      parts,
      ...(row.interruption_json && { interruption: JSON.parse(row.interruption_json) }),
      ...(row.steer ? { steer: true } : {}),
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
    ...(row.trigger_owner_user_id === null ? {} : { backgroundOwnerUserId: row.trigger_owner_user_id }),
    ...(row.trigger_id === null ? {} : { backgroundId: row.trigger_id }),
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

export function validateAttachment(input: AttachmentInput) {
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
  signal.throwIfAborted();
  const parts = await Promise.all(inputs.map(async (input) => {
    signal.throwIfAborted();
    return storeAttachment(blobsDir, input);
  }));
  signal.throwIfAborted();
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
