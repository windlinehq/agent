import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type {
  AgentInteractionEvent,
  AgentScope,
  ConfigPatch,
  CreateProjectInput,
  CreateSessionInput,
  ModelRef,
  PluginRunInvocation,
  Project,
  ProjectConfigResult,
  Session,
  SendMessageResult,
  TurnStreamDelta,
} from "@windline/sdk";
import { isApprovalMode } from "./approvals.js";
import { configPermissions } from "@windline/sdk";

type Io = { out(line: string): void; err(line: string): void };
type Parsed = { flags: Map<string, string | true>; positional: string[] };
type RunFinish = Extract<TurnStreamDelta, { type: "finish" }>;
type AgentCliDispatch = <T>(method: keyof AgentScope, ...values: unknown[]) => Promise<T>;

const help = `Windline Agent

Usage
  windline plugin agent project create [--name NAME] [--workspace DIR] [--provider ID --model ID] [--json]
  windline plugin agent project list [--json]
  windline plugin agent project config PROJECT_ID PLUGIN [JSON_PATCH] [--json]
    Omit JSON_PATCH to show overrides. Set a key to null to inherit it again.
  windline plugin agent session create [--project ID] [--title TITLE] [--provider ID --model ID] [--approval-mode MODE] [--json]
  windline plugin agent session approvals SESSION_ID MODE [--json]
    MODE is manual, auto, bypass or restricted. Bypass accepts all permitted tool prompts.
    New sessions use windline-agent.defaultApprovalMode (manual if unset) unless --approval-mode is given.
  windline plugin agent session list [--project ID] [--json]
  windline plugin agent session send <SESSION_ID> <MESSAGE> [--json]
  windline plugin agent session resume <SESSION_ID> [--json]

Examples
  windline plugin agent project create --name demo --workspace . --provider my-inference --model my-model
  windline plugin agent session create --project PROJECT_ID --title "Planning"
  windline plugin agent session send SESSION_ID "Summarize this workspace"
  windline plugin agent session resume SESSION_ID

Creation options accept --provider and --model together. --model may also be written as provider/model.
When session create omits --project, it uses a project for the current directory or creates one there.
Resume reads one message per line and exits on EOF. In a terminal, enter Ctrl-D when finished.
Use --json for machine-readable command results; resume prints one JSON result per turn.`;

const permissionScope = [
  "agent.projects.read",
  "agent.projects.write",
  "agent.sessions.create",
  "agent.sessions.*",
] as const;

let interactionHandler: ((event: AgentInteractionEvent, signal: AbortSignal) => Promise<void>) | undefined;

export async function handleAgentInteraction(event: AgentInteractionEvent, signal: AbortSignal): Promise<void> {
  await interactionHandler?.(event, signal);
}

class UsageError extends Error {}
class CliOperationError extends Error {}

function parseOptions(args: readonly string[], allowed: ReadonlySet<string>): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  let positionalOnly = false;
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    if (value === "--" && !positionalOnly) {
      positionalOnly = true;
      continue;
    }
    if (positionalOnly) {
      positional.push(value);
      continue;
    }
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    if (!allowed.has(value)) throw new UsageError(`Unknown option ${JSON.stringify(value)}.`);
    if (flags.has(value)) throw new UsageError(`Option ${value} was provided more than once.`);
    if (value === "--json") {
      flags.set(value, true);
      continue;
    }
    const next = args[++i];
    if (next === undefined || next.startsWith("--")) throw new UsageError(`Option ${value} requires a value.`);
    flags.set(value, next);
  }
  return { flags, positional };
}

function flag(parsed: Parsed, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function jsonMode(parsed: Parsed): boolean {
  return parsed.flags.has("--json");
}

function modelRef(parsed: Parsed): ModelRef | undefined {
  const provider = flag(parsed, "--provider");
  const model = flag(parsed, "--model");
  if (provider === undefined && model === undefined) return undefined;
  if (provider !== undefined && model !== undefined) return { provider, model };
  if (provider !== undefined || model === undefined) {
    throw new UsageError("Use --provider and --model together.");
  }
  const separator = model.indexOf("/");
  if (separator < 1 || separator === model.length - 1) {
    throw new UsageError("Write --model as provider/model or provide --provider and --model separately.");
  }
  return { provider: model.slice(0, separator), model: model.slice(separator + 1) };
}

function expectPositionals(parsed: Parsed, count: number, usage: string): void {
  if (parsed.positional.length !== count) throw new UsageError(`Usage: ${usage}`);
}

function formatProject(project: Project): string {
  const model = project.defaultModel ? ` ${project.defaultModel.provider}/${project.defaultModel.model}` : "";
  return `${project.id}\t${project.name}\t${project.workspaceDir}${model}`;
}

function formatSession(session: Session): string {
  return `${session.id}\t${session.title ?? "(untitled)"}\t${session.projectId}\t${session.status}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rejectFinished(finish: RunFinish): void {
  if (finish.outcome === "completed") return;
  const detail = finish.error ? ` ${finish.error}` : finish.errorCode ? ` (${finish.errorCode})` : "";
  throw new CliOperationError(`Agent run ${finish.outcome}${detail}`);
}

class InputLines {
  private reader?: ReadlineInterface;
  private iterator?: AsyncIterator<string>;
  private pending?: Promise<IteratorResult<string>>;
  private ended = false;

  async next(prompt?: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.ended || signal?.aborted) return undefined;
    if (prompt) process.stderr.write(prompt);
    if (!this.iterator) {
      this.reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
      this.iterator = this.reader[Symbol.asyncIterator]();
    }
    // Readline cannot cancel an individual read. Reuse it when a prompt expires.
    this.pending ??= this.iterator.next();
    const cancelled = Promise.withResolvers<undefined>();
    const abort = () => cancelled.resolve(undefined);
    signal?.addEventListener("abort", abort, { once: true });
    const next = await Promise.race([this.pending, cancelled.promise]);
    signal?.removeEventListener("abort", abort);
    if (!next) return undefined;
    this.pending = undefined;
    if (next.done) {
      this.ended = true;
      return undefined;
    }
    return next.value;
  }

  close(): void {
    this.ended = true;
    this.reader?.close();
  }
}

function interactionPrompt(event: AgentInteractionEvent): string {
  const options = event.options?.map((option) => `  ${option.id}: ${option.label}${option.description ? ` - ${option.description}` : ""}`).join("\n");
  const text = `${event.prompt}${options ? `\n${options}` : ""}`;
  return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

async function interactionResponse(
  event: AgentInteractionEvent,
  lines: InputLines,
  io: Io,
  signal: AbortSignal,
): Promise<{ approved?: boolean; selectedOptionId?: string; text?: string }> {
  if (event.kind === "approval") {
    const answer = await lines.next(`${interactionPrompt(event)}\nApprove? [y/N] `, signal);
    return { approved: answer?.trim().toLowerCase() === "y" || answer?.trim().toLowerCase() === "yes" };
  }
  if (event.options?.length) {
    const answer = await lines.next(`${interactionPrompt(event)}\nChoose an option id or label: `, signal);
    if (answer === undefined) return { approved: false };
    const normalized = answer.trim().toLowerCase();
    const selected = event.options.find((option) => option.id.toLowerCase() === normalized || option.label.toLowerCase() === normalized);
    if (!selected) {
      io.err("No matching interaction option was selected; the request was declined.");
      return { approved: false };
    }
    return { selectedOptionId: selected.id };
  }
  const answer = await lines.next(`${interactionPrompt(event)}\n> `, signal);
  return answer === undefined ? { approved: false } : { text: answer };
}

async function createDelegation(invocation: PluginRunInvocation, extraPermissions: readonly string[] = []): Promise<string> {
  if (invocation.context.name !== "windline-agent") {
    throw new CliOperationError("The Agent CLI must run as the windline-agent plugin.");
  }
  const signed = invocation.context.tokens.signDelegation({
    token: invocation.token,
    plugin: invocation.context.name,
    permissions: [...permissionScope, ...extraPermissions],
  });
  if (signed.userId !== invocation.userId) {
    throw new CliOperationError("Core supplied a token for a different CLI user.");
  }
  return signed.delegation;
}

export async function runAgentCli(invocation: PluginRunInvocation, dispatch: AgentCliDispatch): Promise<number> {
  const args = [...invocation.args];
  const io: Io = {
    out(line) { console.log(line); },
    err(line) { console.error(line); },
  };

  if (args.length === 0 || args[0] === "--help" || args[0] === "help" || args[1] === "--help" ||
      (args.slice(2).includes("--help") && !args.slice(2).includes("--"))) {
    io.out(help);
    return 0;
  }

  const reader = new InputLines();
  let proof: string | undefined;
  let commandJson = false;
  const call = async <T>(method: keyof AgentScope, ...values: unknown[]): Promise<T> => {
    return await dispatch<T>(method, ...values);
  };

  try {
    const group = args[0];
    const subcommand = args[1];
    if (group !== "project" && group !== "session") throw new UsageError(`Unknown Agent command ${JSON.stringify(group)}.\n\n${help}`);
    if (!subcommand || subcommand === "--help") {
      io.out(help);
      return 0;
    }

    proof = await createDelegation(invocation);
    const auth = { delegation: proof };

    if (group === "project" && subcommand === "create") {
      const parsed = parseOptions(args.slice(2), new Set(["--name", "--workspace", "--provider", "--model", "--json"]));
      expectPositionals(parsed, 0, "project create [options]");
      const workspaceDir = resolve(flag(parsed, "--workspace") ?? process.cwd());
      const name = flag(parsed, "--name") ?? (basename(workspaceDir) || "project");
      const defaultModel = modelRef(parsed);
      const input: CreateProjectInput = {
        name,
        workspaceDir,
        ...(defaultModel ? { defaultModel } : {}),
        delegation: proof,
      };
      const project = await call<Project>("createProject", input);
      if (jsonMode(parsed)) io.out(JSON.stringify(project));
      else io.out(`Created project ${project.id} (${project.name}).`);
      return 0;
    }

    if (group === "project" && subcommand === "config") {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      if (![2, 3].includes(parsed.positional.length)) {
        throw new UsageError("Usage: project config PROJECT_ID PLUGIN [JSON_PATCH] [--json]");
      }
      const [projectId, plugin, input] = parsed.positional;
      if (!await call<Project | null>("getProject", projectId, auth)) throw new CliOperationError("Project not found.");
      let patch: ConfigPatch | undefined;
      if (input !== undefined) {
        try { patch = JSON.parse(input); } catch { throw new UsageError("Expected a JSON object patch."); }
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new UsageError("Expected a JSON object patch.");
      }
      const configDelegation = await createDelegation(invocation, [
        configPermissions.read(plugin),
        ...(patch === undefined ? [] : [configPermissions.override(plugin)]),
      ]);
      const configAuth = { delegation: configDelegation };
      const current = await call<ProjectConfigResult>("getProjectConfig", projectId, plugin, configAuth);
      const result = patch === undefined
        ? current
        : await call<ProjectConfigResult>("patchProjectConfig", projectId, plugin, current.revision, patch, configAuth);
      io.out(JSON.stringify(result.overrides, null, jsonMode(parsed) ? undefined : 2));
      return 0;
    }

    if (group === "project" && subcommand === "list") {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      expectPositionals(parsed, 0, "project list [--json]");
      const projects = await call<Project[]>("listProjects", auth);
      if (jsonMode(parsed)) io.out(JSON.stringify(projects));
      else for (const project of projects) io.out(formatProject(project));
      return 0;
    }

    if (group === "session" && subcommand === "create") {
      const parsed = parseOptions(args.slice(2), new Set(["--project", "--title", "--provider", "--model", "--approval-mode", "--json"]));
      expectPositionals(parsed, 0, "session create [options]");
      const approvalMode = flag(parsed, "--approval-mode");
      if (approvalMode !== undefined && !isApprovalMode(approvalMode)) throw new UsageError("Expected manual, auto, bypass or restricted.");
      const requestedModel = modelRef(parsed);
      const projects = await call<Project[]>("listProjects", auth);
      let project: Project | undefined;
      const requestedProject = flag(parsed, "--project");
      if (requestedProject) {
        project = projects.find((candidate) => candidate.id === requestedProject);
        if (!project) throw new CliOperationError(`Project ${JSON.stringify(requestedProject)} was not found.`);
      } else {
        const currentDirectory = await realpath(process.cwd());
        project = projects.find((candidate) => resolve(candidate.workspaceDir) === currentDirectory);
      }
      if (!project) {
        const workspaceDir = resolve(process.cwd());
        project = await call<Project>("createProject", {
          name: basename(workspaceDir) || "project",
          workspaceDir,
          ...(requestedModel ? { defaultModel: requestedModel } : {}),
          delegation: proof,
        } satisfies CreateProjectInput);
      }
      const input: CreateSessionInput = {
        ...(approvalMode === undefined ? {} : { approvalMode }),
        projectId: project.id,
        ...(flag(parsed, "--title") ? { title: flag(parsed, "--title")! } : {}),
        ...(requestedModel ? { model: requestedModel } : {}),
        delegation: proof,
      };
      const session = await call<Session>("createSession", input);
      if (jsonMode(parsed)) io.out(JSON.stringify(session));
      else io.out(`Created session ${session.id} in project ${project.id}.`);
      return 0;
    }

    if (group === "session" && subcommand === "approvals") {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      expectPositionals(parsed, 2, "session approvals SESSION_ID MODE [--json]");
      const [sessionId, approvalMode] = parsed.positional;
      if (!isApprovalMode(approvalMode)) throw new UsageError("Expected manual, auto, bypass or restricted.");
      const session = await call<Session>("updateSession", sessionId, { approvalMode }, auth);
      io.out(jsonMode(parsed) ? JSON.stringify(session) : `Session ${session.id} approvals set to ${session.approvalMode}.`);
      return 0;
    }

    if (group === "session" && subcommand === "list") {
      const parsed = parseOptions(args.slice(2), new Set(["--project", "--json"]));
      expectPositionals(parsed, 0, "session list [--project ID] [--json]");
      const sessions: Session[] = [];
      let cursor: string | undefined;
      do {
        const result = await call<{ sessions: Session[]; nextCursor?: string }>("listSessions", {
          ...(flag(parsed, "--project") ? { projectId: flag(parsed, "--project")! } : {}),
          limit: 500,
          ...(cursor ? { cursor } : {}),
          delegation: proof,
        });
        sessions.push(...result.sessions);
        cursor = result.nextCursor;
      } while (cursor);
      if (jsonMode(parsed)) io.out(JSON.stringify(sessions));
      else for (const session of sessions) io.out(formatSession(session));
      return 0;
    }

    if (group === "session" && (subcommand === "send" || subcommand === "resume")) {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      const expected = subcommand === "send" ? 2 : 1;
      expectPositionals(parsed, expected, subcommand === "send"
        ? "session send <SESSION_ID> <MESSAGE> [--json]"
        : "session resume <SESSION_ID> [--json]");
      const sessionId = parsed.positional[0];
      commandJson = jsonMode(parsed);

      if (subcommand === "send") {
        const result = await sendTurn(sessionId, parsed.positional[1]);
        printTurn(result, sessionId);
        return 0;
      }

      const session = await call<Session | null>("getSession", sessionId, auth);
      if (!session) throw new CliOperationError(`Session ${JSON.stringify(sessionId)} was not found.`);
      while (true) {
        const line = await reader.next(process.stdin.isTTY ? "you> " : undefined);
        if (line === undefined) break;
        if (line.trim().length === 0) continue;
        const result = await sendTurn(sessionId, line, { declineInteractions: !process.stdin.isTTY });
        printTurn(result, sessionId);
      }
      return 0;
    }

    throw new UsageError(`Unknown Agent command ${JSON.stringify(`${group} ${subcommand}`)}.\n\n${help}`);
  } catch (error) {
    const message = errorText(error);
    const safeMessage = invocation.token ? message.split(invocation.token).join("[redacted]") : message;
    io.err(safeMessage);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    interactionHandler = undefined;
    reader.close();
  }

  async function sendTurn(
    sessionId: string,
    message: string,
    options: { declineInteractions?: boolean } = {},
  ): Promise<{ text: string; runId: string }> {
    if (!proof) throw new CliOperationError("CLI delegation is unavailable.");
    let finished = false;
    let interrupted = false;
    let runId: string | undefined;
    let cancelPromise: Promise<unknown> | undefined;
    let cancelFailure: { error: unknown } | undefined;
    let text = "";
    const done = Promise.withResolvers<RunFinish>();
    const cancel = (id: string) => {
      if (cancelPromise) return;
      cancelPromise = call("cancelRun", sessionId, id, { reason: "CLI interrupted.", delegation: proof })
        .catch((error) => { cancelFailure = { error }; });
    };
    const onSignal = () => {
      if (finished) return;
      interrupted = true;
      if (runId) cancel(runId);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    let prompts = Promise.resolve();
    interactionHandler = (event, signal) => {
      prompts = prompts.then(() => answerInteraction(event, signal)).catch(() => {
        if (!signal.aborted && !finished) io.err("Could not answer the Agent interaction.");
      });
      return prompts;
    };
    async function answerInteraction(event: AgentInteractionEvent, signal: AbortSignal) {
      if (finished || signal.aborted || event.sessionId !== sessionId || !proof) return;
      if (event.runId && runId && event.runId !== runId) return;
      let answer: { approved?: boolean; selectedOptionId?: string; text?: string };
      if (options.declineInteractions) {
        io.err("Declined Agent interaction during piped session resume; stdin lines are reserved for follow-up messages.");
        answer = { approved: false };
      } else {
        answer = await interactionResponse(event, reader, io, signal);
        if (signal.aborted || finished) return;
      }
      const response = await call<{ accepted: boolean }>("respondToInteraction", event.interactionId, {
        sessionId,
        ...(event.runId ? { runId: event.runId } : {}),
        ...(event.operationRef ? { operationRef: event.operationRef } : {}),
        ...answer,
        delegation: proof,
      });
      if (!response.accepted) io.err(`Agent interaction response was not accepted (${"reason" in response ? response.reason : "unknown reason"}).`);
    }
    try {
      const result = await call<SendMessageResult>("sendMessage", {
        sessionId,
        parts: [{ type: "text", text: message }],
        delegation: proof,
      }, {
        onDelta(delta: TurnStreamDelta) {
          if (delta.type === "text_delta") text += delta.text;
          if (delta.type === "finish") {
            finished = true;
            done.resolve(delta);
          }
        },
      });
      runId = result.runId;
      if (interrupted && !finished) cancel(runId);
      if (cancelPromise) await cancelPromise;
      if (cancelFailure) throw cancelFailure.error;
      const finish = await done.promise;
      rejectFinished(finish);
      if (interrupted) throw new CliOperationError("Agent run cancelled by signal.");
      return { text, runId };
    } catch (error) {
      if (interrupted && !(error instanceof CliOperationError)) {
        throw new CliOperationError(`Agent run cancelled by signal. ${errorText(error)}`);
      }
      throw error;
    } finally {
      finished = true;
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  function printTurn(result: { text: string; runId: string }, sessionId: string): void {
    if (commandJson) io.out(JSON.stringify({ sessionId, runId: result.runId, outcome: "completed", text: result.text }));
    else if (result.text.length > 0) process.stdout.write(`${result.text}\n`);
  }
}
