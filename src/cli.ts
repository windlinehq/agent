import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { realpath } from "node:fs/promises";
import { basename, resolve } from "node:path";
import type {
  AgentInteractionEvent,
  AgentScope,
  CliDocSpec,
  ConfigPatch,
  CreateProjectInput,
  CreateSessionInput,
  ModelRef,
  PluginCliHost,
  PluginRunInvocation,
  Project,
  ProjectConfigResult,
  Session,
  SendMessageResult,
  TurnStreamDelta,
} from "@windline/sdk";
import { configPermissions } from "@windline/sdk";
import { isApprovalMode } from "./approvals.js";
import { setupAgent } from "./setup.js";

type Io = { out(line: string): void; err(line: string): void };
type Parsed = { flags: Map<string, string | true>; positional: string[] };
type RunFinish = Extract<TurnStreamDelta, { type: "finish" }>;
type AgentCliMethod = keyof AgentScope | "transferSession";
type AgentCliDispatch = <T>(method: AgentCliMethod, ...values: unknown[]) => Promise<T>;

export const agentCliDoc: CliDocSpec = {
  title: "Windline Agent",
  command: "windline plugin agent",
  sections: [
    {
      title: "Configuration",
      commands: [{
        name: "setup", hint: "Choose a default model and review Agent defaults",
        tip: "Requires an interactive terminal. Review the settings before saving.",
      }],
    },
    {
      title: "Projects",
      commands: [
        {
          name: "project",
          hint: "Create, list or configure projects",
          actions: [
            { name: "list", hint: "List projects", args: "[--json]" },
            {
              name: "create",
              hint: "Create a project for a workspace directory",
              args: "[--name <name>] [--workspace <dir>] [--provider <id> --model <id>] [--json]",
            },
            {
              name: "config",
              hint: "Show or update project overrides for a plugin",
              args: "<project-id> <plugin> [json-patch] [--json]",
            },
          ],
          tip: "Try windline plugin agent project create --name demo --workspace .",
        },
      ],
    },
    {
      title: "Sessions",
      commands: [
        {
          name: "session",
          hint: "Create, send to or resume sessions",
          actions: [
            { name: "list", hint: "List sessions", args: "[--project <id>] [--json]" },
            {
              name: "create",
              hint: "Start a session in a project",
              args: "[--project <id>] [--title <title>] [--provider <id> --model <id>] [--approval-mode <mode>] [--json]",
            },
            { name: "send", hint: "Send one message and print the reply", args: "<session-id> <message> [--json]" },
            { name: "resume", hint: "Continue a session line by line", args: "<session-id> [--json]" },
            { name: "transfer", hint: "Transfer ownership of an idle session", args: "<session-id> <user-id> [--json]" },
            {
              name: "approvals",
              hint: "Change tool approval mode for a session",
              args: "<session-id> <manual|auto|bypass|restricted> [--json]",
            },
          ],
          tip: 'Try windline plugin agent session send <session-id> "Summarize this workspace"',
        },
      ],
    },
  ],
};

const help = `Windline Agent

Usage
  windline plugin agent setup
  windline plugin agent project create [--name NAME] [--workspace DIR] [--provider ID --model ID] [--json]
  windline plugin agent project list [--json]
  windline plugin agent project config PROJECT_ID PLUGIN [JSON_PATCH] [--json]
    Omit JSON_PATCH to show overrides. Set a key to null to inherit it again.
  windline plugin agent session create [--project ID] [--title TITLE] [--provider ID --model ID] [--approval-mode MODE] [--json]
  windline plugin agent session approvals SESSION_ID MODE [--json]
    MODE is manual, auto, bypass or restricted. Bypass accepts all permitted tool prompts.
    New sessions use windline-agent.defaultApprovalMode (manual if unset) unless --approval-mode is given.
  windline plugin agent session transfer <SESSION_ID> <USER_ID> [--json]
  windline plugin agent session list [--project ID] [--json]
  windline plugin agent session send <SESSION_ID> <MESSAGE> [--json]
  windline plugin agent session resume <SESSION_ID> [--json]

Examples
  windline plugin agent project create --name demo --workspace . --provider my-inference --model my-model
  windline plugin agent session create --project PROJECT_ID --title "Planning"
  windline plugin agent session transfer SESSION_ID USER_ID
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

class UsageError extends Error {
  readonly topic?: readonly string[];
  constructor(message: string, topic?: readonly string[]) {
    super(message);
    this.topic = topic;
  }
}
class CliOperationError extends Error {}

function parseOptions(args: readonly string[], allowed: ReadonlySet<string>): Parsed {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  let positionalOnly = false;
  for (let i = 0; i < args.length; i++) {
    const value = args[i]!;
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

function expectPositionals(parsed: Parsed, count: number, usage: string, topic?: readonly string[]): void {
  if (parsed.positional.length !== count) throw new UsageError(`Usage: ${usage}`, topic);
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

function resolveHelpTopic(args: readonly string[], cli: PluginCliHost | undefined): string[] | undefined {
  if (cli) {
    const parsed = cli.parseHelpTopic(args, agentCliDoc);
    if (parsed) return parsed;
  }
  const stop = args.indexOf("--");
  const active = stop === -1 ? args : args.slice(0, stop);
  if (active[0] === "help") return active.slice(1);
  if (active.includes("--help") || active.includes("-h")) {
    const filtered = active.filter((item) => item !== "--help" && item !== "-h");
    if (filtered.length <= 2) return filtered;
    return [];
  }
  return undefined;
}

export async function runAgentCli(invocation: PluginRunInvocation, dispatch: AgentCliDispatch): Promise<number> {
  const cli = invocation.cli;
  let args = [...invocation.args];
  const io: Io = cli?.io ?? {
    out(line) { console.log(line); },
    err(line) { console.error(line); },
  };

  const topic = resolveHelpTopic(args, cli);
  if (topic) {
    if (!topic.length && !cli?.interactive) {
      io.out(help);
      return 0;
    }
    if (cli) {
      const rendered = cli.renderHelp(agentCliDoc, topic);
      if (rendered) {
        io.out(rendered);
        return 0;
      }
      io.err(cli.ui.pc.red("Unknown help topic. Try windline plugin agent --help."));
      return 2;
    }
    io.out(help);
    return 0;
  }

  if (args.length === 0 && !cli?.interactive) {
    io.out(help);
    return 0;
  }

  const reader = new InputLines();
  let proof: string | undefined;
  let commandJson = false;
  const call = async <T>(method: AgentCliMethod, ...values: unknown[]): Promise<T> => {
    return await dispatch<T>(method, ...values);
  };

  async function listAllSessions(delegation: string, projectId?: string): Promise<Session[]> {
    const sessions: Session[] = [];
    let cursor: string | undefined;
    do {
      const result = await call<{ sessions: Session[]; nextCursor?: string }>("listSessions", {
        ...(projectId ? { projectId } : {}),
        limit: 500,
        ...(cursor ? { cursor } : {}),
        delegation,
      });
      sessions.push(...result.sessions);
      cursor = result.nextCursor;
    } while (cursor);
    return sessions;
  }

  async function chooseProject(host: PluginCliHost, delegation: string): Promise<string> {
    const projects = await call<Project[]>("listProjects", { delegation });
    if (!projects.length) {
      throw new CliOperationError("No projects yet. Try windline plugin agent project create.");
    }
    return host.prompts.select(
      "Project",
      projects.map((project) => ({
        value: project.id,
        label: `${project.name} (${project.id})`,
        hint: project.workspaceDir,
      })),
      true,
    );
  }

  async function chooseSession(host: PluginCliHost, delegation: string): Promise<string> {
    const sessions = await listAllSessions(delegation);
    if (!sessions.length) {
      throw new CliOperationError("No sessions yet. Try windline plugin agent session create.");
    }
    return host.prompts.select(
      "Session",
      sessions.map((session) => ({
        value: session.id,
        label: `${session.title ?? "(untitled)"} (${session.id})`,
        hint: session.status,
      })),
      true,
    );
  }

  try {
    let fromMenu = false;
    if (cli?.interactive) {
      if (args.length === 0 || (args.length === 1 && (args[0] === "project" || args[0] === "session"))) {
        const picked = await cli.browseMenu(agentCliDoc, args[0]);
        if (!picked) return 0;
        args = picked;
        fromMenu = true;
      }
    }

    const group = args[0];
    const subcommand = args[1];
    if (group === "setup") {
      if (!cli?.interactive || args.length !== 1) {
        throw new UsageError("Run windline plugin agent setup without options in an interactive terminal.", ["setup"]);
      }
      return await setupAgent(invocation, cli);
    }
    if (group !== "project" && group !== "session") {
      throw new UsageError(
        cli?.interactive ? `Unknown Agent command "${group}".` : `Unknown Agent command ${JSON.stringify(group)}.\n\n${help}`,
        [],
      );
    }
    if (!subcommand) {
      if (cli?.interactive) {
        io.out(cli.renderHelp(agentCliDoc, [group]) ?? help);
      } else {
        io.out(help);
      }
      return 0;
    }

    proof = await createDelegation(invocation);
    const auth = { delegation: proof };

    // Complete missing positional arguments interactively on a TTY, feeding the exact same argv path.
    if (cli?.interactive && !args.includes("--json")) {
      if (fromMenu && group === "project" && subcommand === "create" && args.length === 2) {
        const workspace = await cli.prompts.text("Workspace directory", {
          initialValue: process.cwd(),
          defaultValue: process.cwd(),
        });
        const defaultName = basename(resolve(workspace)) || "project";
        const name = await cli.prompts.text("Project name", {
          initialValue: defaultName,
          defaultValue: defaultName,
        });
        args = ["project", "create", "--workspace", workspace, "--name", name];
      } else if (group === "project" && subcommand === "config") {
        const tail = args.slice(2);
        if (!tail.some((item) => item.startsWith("--")) && tail.length < 2) {
          const projectId = tail[0] ?? await chooseProject(cli, proof);
          const pluginName = tail[1] ?? await cli.prompts.text("Plugin name", { placeholder: "windline-files" });
          args = ["project", "config", projectId, pluginName];
        }
      } else if (fromMenu && group === "session" && subcommand === "create" && args.length === 2) {
        const projects = await call<Project[]>("listProjects", auth);
        let projectId: string | undefined;
        if (projects.length) {
          const chosen = await cli.prompts.select("Project", [
            { value: "__cwd__", label: "Current directory", hint: process.cwd() },
            ...projects.map((project) => ({
              value: project.id,
              label: `${project.name} (${project.id})`,
              hint: project.workspaceDir,
            })),
          ], true);
          if (chosen !== "__cwd__") projectId = chosen;
        }
        const title = await cli.prompts.text("Session title (optional)", { allowEmpty: true, placeholder: "Planning" });
        args = [
          "session",
          "create",
          ...(projectId ? ["--project", projectId] : []),
          ...(title ? ["--title", title] : []),
        ];
      } else if (group === "session" && subcommand === "send") {
        const tail = args.slice(2);
        if (!tail.some((item) => item.startsWith("--")) && tail.length < 2) {
          const sessionId = tail[0] ?? await chooseSession(cli, proof);
          const message = tail[1] ?? await cli.prompts.text("Message", { placeholder: "Summarize this workspace" });
          args = ["session", "send", sessionId, message];
        }
      } else if (group === "session" && subcommand === "resume") {
        const tail = args.slice(2);
        if (!tail.some((item) => item.startsWith("--")) && tail.length < 1) {
          const sessionId = await chooseSession(cli, proof);
          args = ["session", "resume", sessionId];
        }
      } else if (group === "session" && subcommand === "approvals") {
        const tail = args.slice(2);
        if (!tail.some((item) => item.startsWith("--")) && tail.length < 2) {
          const sessionId = tail[0] ?? await chooseSession(cli, proof);
          const mode = tail[1] ?? await cli.prompts.select("Approval mode", [
            { value: "manual", hint: "Prompt before running tools" },
            { value: "auto", hint: "Approve safe tools automatically" },
            { value: "bypass", hint: "Accept all permitted tool prompts" },
            { value: "restricted", hint: "Decline tool approval prompts" },
          ]);
          if (mode === "bypass") {
            const confirmed = await cli.prompts.confirm(
              `Enable bypass approvals for session "${sessionId}"? All permitted tool prompts will be accepted automatically.`,
            );
            if (!confirmed) return 0;
          }
          args = ["session", "approvals", sessionId, mode];
        }
      } else if (group === "session" && subcommand === "transfer") {
        const tail = args.slice(2);
        if (!tail.some((item) => item.startsWith("--")) && tail.length < 2) {
          const sessionId = tail[0] ?? await chooseSession(cli, proof);
          const userId = await cli.prompts.text("New owner user ID", { placeholder: "user-id" });
          if (!await cli.prompts.confirm(`Give "${userId}" ownership of session "${sessionId}" and its full history?`, false)) return 0;
          args = ["session", "transfer", sessionId, userId];
        }
      }
    }

    if (group === "project" && subcommand === "create") {
      const parsed = parseOptions(args.slice(2), new Set(["--name", "--workspace", "--provider", "--model", "--json"]));
      expectPositionals(parsed, 0, "project create [options]", ["project", "create"]);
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
      else {
        const line = `Created project ${project.id} (${project.name}).`;
        io.out(cli?.ui.color ? cli.ui.pc.green(cli.terminalLine(line)) : line);
      }
      return 0;
    }

    if (group === "project" && subcommand === "config") {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      if (![2, 3].includes(parsed.positional.length)) {
        throw new UsageError("Usage: project config PROJECT_ID PLUGIN [JSON_PATCH] [--json]", ["project", "config"]);
      }
      const [projectId, plugin, input] = parsed.positional as [string, string, string | undefined];
      if (!await call<Project | null>("getProject", projectId, auth)) throw new CliOperationError("Project not found.");
      let patch: ConfigPatch | undefined;
      if (input !== undefined) {
        try { patch = JSON.parse(input); } catch { throw new UsageError("Expected a JSON object patch.", ["project", "config"]); }
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
          throw new UsageError("Expected a JSON object patch.", ["project", "config"]);
        }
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
      expectPositionals(parsed, 0, "project list [--json]", ["project", "list"]);
      const projects = await call<Project[]>("listProjects", auth);
      if (jsonMode(parsed)) io.out(JSON.stringify(projects));
      else if (cli?.ui.color) {
        if (!projects.length) {
          io.out(cli.emptyHint("No projects.", "windline plugin agent project create"));
        } else {
          io.out(cli.table(
            ["ID", "Name", "Workspace", "Model"],
            projects.map((project) => [
              project.id,
              project.name,
              project.workspaceDir,
              project.defaultModel ? `${project.defaultModel.provider}/${project.defaultModel.model}` : "",
            ]),
          ));
        }
      } else {
        for (const project of projects) io.out(formatProject(project));
      }
      return 0;
    }

    if (group === "session" && subcommand === "create") {
      const parsed = parseOptions(args.slice(2), new Set(["--project", "--title", "--provider", "--model", "--approval-mode", "--json"]));
      expectPositionals(parsed, 0, "session create [options]", ["session", "create"]);
      const approvalMode = flag(parsed, "--approval-mode");
      if (approvalMode !== undefined && !isApprovalMode(approvalMode)) {
        throw new UsageError("Expected manual, auto, bypass or restricted.", ["session", "create"]);
      }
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
      else {
        const line = `Created session ${session.id} in project ${project.id}.`;
        io.out(cli?.ui.color ? cli.ui.pc.green(cli.terminalLine(line)) : line);
      }
      return 0;
    }

    if (group === "session" && subcommand === "approvals") {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      expectPositionals(parsed, 2, "session approvals SESSION_ID MODE [--json]", ["session", "approvals"]);
      const [sessionId, approvalMode] = parsed.positional as [string, string];
      if (!isApprovalMode(approvalMode)) {
        throw new UsageError("Expected manual, auto, bypass or restricted.", ["session", "approvals"]);
      }
      const session = await call<Session>("updateSession", sessionId, { approvalMode }, auth);
      if (jsonMode(parsed)) io.out(JSON.stringify(session));
      else {
        const line = `Session ${session.id} approvals set to ${session.approvalMode}.`;
        io.out(cli?.ui.color ? cli.ui.pc.green(cli.terminalLine(line)) : line);
      }
      return 0;
    }

    if (group === "session" && subcommand === "transfer") {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      expectPositionals(parsed, 2, "session transfer SESSION_ID USER_ID [--json]", ["session", "transfer"]);
      const [sessionId, newOwnerUserId] = parsed.positional as [string, string];
      if (invocation.userId !== "root") {
        throw new CliOperationError("Only root can transfer session ownership.");
      }
      if (newOwnerUserId === "root") {
        throw new CliOperationError("The destination user must not be root.");
      }
      const session = await call<Session>("transferSession", sessionId, newOwnerUserId, auth);
      if (jsonMode(parsed)) io.out(JSON.stringify(session));
      else {
        const line = `Transferred session ${session.id} to ${session.ownerUserId}.`;
        const safeLine = cli?.terminalLine(line) ?? line;
        io.out(cli?.ui.color ? cli.ui.pc.green(safeLine) : safeLine);
      }
      return 0;
    }

    if (group === "session" && subcommand === "list") {
      const parsed = parseOptions(args.slice(2), new Set(["--project", "--json"]));
      expectPositionals(parsed, 0, "session list [--project ID] [--json]", ["session", "list"]);
      const sessions = await listAllSessions(proof, flag(parsed, "--project"));
      if (jsonMode(parsed)) io.out(JSON.stringify(sessions));
      else if (cli?.ui.color) {
        if (!sessions.length) {
          io.out(cli.emptyHint("No sessions.", "windline plugin agent session create"));
        } else {
          io.out(cli.table(
            ["ID", "Title", "Project", "Status"],
            sessions.map((session) => [
              session.id,
              session.title ?? "(untitled)",
              session.projectId,
              session.status === "active"
                ? session.status
                : cli.badge(session.status, "neutral"),
            ]),
            { rawColumns: [3] },
          ));
        }
      } else {
        for (const session of sessions) io.out(formatSession(session));
      }
      return 0;
    }

    if (group === "session" && (subcommand === "send" || subcommand === "resume")) {
      const parsed = parseOptions(args.slice(2), new Set(["--json"]));
      const expected = subcommand === "send" ? 2 : 1;
      expectPositionals(parsed, expected, subcommand === "send"
        ? "session send <SESSION_ID> <MESSAGE> [--json]"
        : "session resume <SESSION_ID> [--json]", ["session", subcommand]);
      const sessionId = parsed.positional[0]!;
      commandJson = jsonMode(parsed);

      if (subcommand === "send") {
        const result = await sendTurn(sessionId, parsed.positional[1]!);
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

    throw new UsageError(
      cli?.interactive
        ? `Unknown Agent command "${group} ${subcommand}".`
        : `Unknown Agent command ${JSON.stringify(`${group} ${subcommand}`)}.\n\n${help}`,
      [group],
    );
  } catch (error) {
    if (cli?.isCancelled(error)) {
      return cli.printError(error);
    }
    const message = errorText(error);
    const safeMessage = invocation.token ? message.split(invocation.token).join("[redacted]") : message;
    if (error instanceof UsageError) {
      if (cli?.interactive) {
        return cli.printUsageError(safeMessage, agentCliDoc, error.topic);
      }
      io.err(safeMessage);
      return 2;
    }
    io.err(cli?.ui.color ? cli.ui.pc.red(cli.terminalLine(safeMessage)) : safeMessage);
    return 1;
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
