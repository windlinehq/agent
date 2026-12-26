import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import { createPluginCliHost, startCore } from "../../core/src/index";
import { PromptCancelled } from "../../core/src/cli-prompts";
import type { CliPrompts, PluginContext, PluginRunInvocation, Project, Session } from "@windline/sdk";
import { runAgentCli } from "../src/cli";

const repoRoot = resolve(import.meta.dir, "../..");
const agentRepo = resolve(repoRoot, "agent");
const coreCli = resolve(repoRoot, "core/bin/windline.ts");
const providerName = "cli-fake";
const modelName = "fixture-model";
const servicePermissions = [
  "agent.projects.read",
  "agent.sessions.create",
  "agent.sessions.*",
  "inference.run",
  `inference.providers.${providerName}.run`,
];

type ProcessResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };
type RunningProcess = { child: ChildProcess; result: Promise<ProcessResult> };

async function createCliHome(options: { projectWrite?: boolean } = {}): Promise<{
  root: string;
  home: string;
  fakeLog: string;
  dispose(): Promise<void>;
  grant(permission: string): Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "windline-agent-cli-"));
  const home = join(root, "home");
  const pluginRoot = join(home, "plugins");
  const agentPlugin = join(pluginRoot, "windline-agent");
  const fakePlugin = join(pluginRoot, providerName);
  const fakeLog = join(root, "fake-provider.jsonl");
  await mkdir(agentPlugin, { recursive: true });
  await mkdir(fakePlugin, { recursive: true });
  await writeFile(fakeLog, "");

  await cp(join(agentRepo, "windline.json"), join(agentPlugin, "windline.json"));
  await cp(join(agentRepo, "src"), join(agentPlugin, "src"), { recursive: true });
  const agentModules = join(agentRepo, "node_modules");
  await access(agentModules);
  await symlink(agentModules, join(agentPlugin, "node_modules"), "dir");

  await writeFile(join(fakePlugin, "windline.json"), JSON.stringify({
    name: providerName,
    entry: "provider.ts",
    provides: ["inference@1"],
    config: { type: "object", properties: {
      prefix: { type: "string", "x-windline": { live: true, editable: true, contextual: true } },
    } },
    want: ["agent@1"],
  }));
  await writeFile(join(fakePlugin, "provider.ts"), `
    import { appendFileSync } from "node:fs";
    let context;
    let interactionRequested = false;
    const provider = {
      async getCapabilities() {
        return {
          provider: ${JSON.stringify(providerName)}, label: "CLI fixture", supportsStreaming: true,
          supportsTools: false, supportsStructuredOutput: false, supportsImages: false,
          canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
          triggersOwnCompaction: false, exposesCompactionBoundary: false,
        };
      },
      async listModels() {
        return [{ provider: ${JSON.stringify(providerName)}, id: ${JSON.stringify(modelName)}, label: "Fixture", supportsTools: false, supportsStreaming: true, contextWindow: 8192 }];
      },
      async run(call, request, options) {
        const required = ["inference.run", ${JSON.stringify(`inference.providers.${providerName}.run`)}];
        const denied = required.filter((permission) => !context.permissions.check({ permission, principal: call.caller }).allowed);
        if (denied.length) throw new Error("Missing fixture provider grants: " + denied.join(", "));
        const entries = request.handoff.entries.map((entry) => ({ role: entry.role, parts: entry.parts }));
        appendFileSync(process.env.WINDLINE_AGENT_FAKE_LOG, JSON.stringify({ entries }) + "\\n");
        if (process.env.WINDLINE_AGENT_FAKE_MODE === "hang") {
          await new Promise((resolve) => options.signal?.addEventListener("abort", resolve, { once: true }));
          return { reason: "cancelled", text: "" };
        }
        if (process.env.WINDLINE_AGENT_FAKE_MODE === "fail") {
          const error = { code: "fixture_failure", message: "fixture provider failed" };
          options.onEvent?.({ type: "finish", reason: "error", error });
          return { reason: "error", text: "", error };
        }
        if (process.env.WINDLINE_AGENT_FAKE_MODE === "parallel-approvals") {
          const decisions = await Promise.all(["first", "second"].map((id) =>
            context.scopes.call("agent@1", "windline-agent", "requestInteraction", {
              sessionId: request.handoff.sessionId, runId: request.runId, kind: "approval",
              operationRef: { kind: "tool_call", id }, prompt: "Approve " + id + "?",
            })
          ));
          return { reason: "stop", text: JSON.stringify(decisions.map((decision) => decision.approved)) };
        }
        if (process.env.WINDLINE_AGENT_FAKE_MODE === "approval" && !interactionRequested) {
          interactionRequested = true;
          const response = await context.scopes.call("agent@1", "windline-agent", "requestInteraction", {
            sessionId: request.handoff.sessionId,
            runId: request.runId,
            kind: "approval",
            prompt: "Approve the fixture action?",
          });
          const text = "approved: " + (response.approved === true);
          options.onEvent?.({ type: "text_delta", text });
          options.onEvent?.({ type: "finish", reason: "stop" });
          return { reason: "stop", text };
        }
        const inputId = request.handoff.input?.fromEntryId;
        const input = request.handoff.entries.find((entry) => entry.id === inputId) ?? request.handoff.entries.at(-1);
        const text = (context.config.get().prefix ?? "reply: ") + (input?.parts ?? []).filter((part) => part.type === "text").map((part) => part.text).join("");
        options.onEvent?.({ type: "text_delta", text });
        options.onEvent?.({ type: "finish", reason: "stop" });
        return { reason: "stop", text };
      },
    };
    export default {
      async init(value) { context = value; },
      scopes: { "inference@1": provider },
    };
  `);

  const runtime = await startCore({ home });
  const service = runtime.permissions.createUser("agent-cli-service");
  runtime.permissions.attachPrincipal("plugin:windline-agent", service.id);
  runtime.permissions.attachPrincipal(`plugin:${providerName}`, service.id);
  for (const permission of [...servicePermissions, ...(options.projectWrite ? ["agent.projects.write"] : [])]) {
    runtime.permissions.grantUserPermission(service.id, permission);
  }
  await runtime.stop();

  return {
    root,
    home,
    fakeLog,
    async grant(permission) {
      const core = await startCore({ home });
      try {
        const serviceUser = core.permissions.listUsers().find(({ id }) => id === "agent-cli-service");
        if (!serviceUser) throw new Error("Agent CLI service user disappeared.");
        core.permissions.grantUserPermission(serviceUser.id, permission);
      } finally {
        await core.stop();
      }
    },
    async dispose() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function startCli(home: string, args: string[], options: { input?: string; mode?: string; fakeLog: string; root: string; cwd?: string }): RunningProcess {
  const child = spawn(process.execPath, [coreCli, ...args], {
    cwd: options.cwd ?? agentRepo,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: options.root,
      WINDLINE_HOME: home,
      WINDLINE_AGENT_FAKE_LOG: options.fakeLog,
      ...(options.mode ? { WINDLINE_AGENT_FAKE_MODE: options.mode } : {}),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (value: string) => { stdout += value; });
  child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
  const result = new Promise<ProcessResult>((resolveResult, rejectResult) => {
    child.once("error", rejectResult);
    child.once("close", (code, signal) => resolveResult({ code, signal, stdout, stderr }));
  });
  if (options.input !== undefined) child.stdin.end(options.input);
  return { child, result };
}

async function runCli(home: string, args: string[], options: { input?: string; mode?: string; fakeLog: string; root: string; cwd?: string }): Promise<ProcessResult> {
  return await startCli(home, args, options).result;
}

async function waitForLog(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const contents = await readFile(path, "utf8");
    if (contents.trim().length > 0) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  throw new Error("The fake inference provider did not receive a turn.");
}

test("Core CLI dispatches durable Agent commands across isolated processes", async () => {
  const env = await createCliHome();
  const cli = { fakeLog: env.fakeLog, root: env.root };
  try {
    const bareHelp = await runCli(env.home, ["plugin", "agent"], cli);
    expect(bareHelp).toMatchObject({ code: 0, signal: null });
    expect(bareHelp.stdout).toContain("windline plugin agent session resume");

    const help = await runCli(env.home, ["plugin", "agent", "--help"], cli);
    expect(help).toMatchObject({ code: 0, signal: null });

    const denied = await runCli(env.home, [
      "plugin", "agent", "project", "create", "--name", "denied", "--workspace", env.root,
    ], cli);
    expect(denied.code).toBe(1);
    expect(denied.stderr).toContain("calling plugin permissions");

    await env.grant("agent.projects.write");
    const createdProject = await runCli(env.home, [
      "plugin", "agent", "project", "create", "--name", "fixture", "--workspace", env.root,
      "--provider", providerName, "--model", modelName, "--json",
    ], cli);
    expect(createdProject).toMatchObject({ code: 0, signal: null, stderr: "" });
    const project = JSON.parse(createdProject.stdout) as Project;
    expect(project).toMatchObject({ name: "fixture", defaultModel: { provider: providerName, model: modelName } });

    const listedProjects = await runCli(env.home, ["plugin", "agent", "project", "list", "--json"], cli);
    expect(JSON.parse(listedProjects.stdout)).toContainEqual(expect.objectContaining({ id: project.id }));

    const createdSession = await runCli(env.home, [
      "plugin", "agent", "session", "create", "--project", project.id, "--title", "CLI conversation", "--json",
    ], cli);
    expect(createdSession).toMatchObject({ code: 0, signal: null, stderr: "" });
    const session = JSON.parse(createdSession.stdout) as Session;
    expect(session).toMatchObject({ projectId: project.id, title: "CLI conversation", ownerUserId: "root" });

    const listedSessions = await runCli(env.home, ["plugin", "agent", "session", "list", "--project", project.id, "--json"], cli);
    expect(JSON.parse(listedSessions.stdout)).toContainEqual(expect.objectContaining({ id: session.id }));

    const sent = await runCli(env.home, ["plugin", "agent", "session", "send", session.id, "hello", "--json"], cli);
    expect(sent).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(JSON.parse(sent.stdout)).toMatchObject({ sessionId: session.id, outcome: "completed", text: "reply: hello" });

    const resumed = await runCli(env.home, ["plugin", "agent", "session", "resume", session.id], {
      ...cli,
      input: "follow up\n",
    });
    expect(resumed).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(resumed.stdout).toBe("reply: follow up\n");

    const emptyResume = await runCli(env.home, ["plugin", "agent", "session", "resume", session.id], { ...cli, input: "" });
    expect(emptyResume).toMatchObject({ code: 0, signal: null, stdout: "", stderr: "" });

    const missingResume = await runCli(env.home, ["plugin", "agent", "session", "resume", "missing-session"], { ...cli, input: "" });
    expect(missingResume.code).toBe(1);
    expect(missingResume.stderr).toContain("was not found");

    const usage = await runCli(env.home, ["plugin", "agent", "session", "send", session.id], cli);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain("Usage: session send");

    const failed = await runCli(env.home, ["plugin", "agent", "session", "send", session.id, "fail me"], {
      ...cli,
      mode: "fail",
    });
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("fixture provider failed");

    const approval = await runCli(env.home, ["plugin", "agent", "session", "send", session.id, "approval", "--json"], {
      ...cli,
      mode: "approval",
      input: "yes\n",
    });
    expect(approval.code).toBe(0);
    expect(approval.stderr).toContain("Approve the fixture action?");
    expect(JSON.parse(approval.stdout)).toMatchObject({ outcome: "completed", text: "approved: true" });

    const requests = (await readFile(env.fakeLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as {
      entries: Array<{ role: string; parts: Array<{ type: string; text?: string }> }>;
    });
    expect(requests).toHaveLength(4);
    const resumedHistory = requests[1].entries.flatMap(({ parts }) => parts.map(({ text }) => text ?? "")).join("\n");
    expect(resumedHistory).toContain("hello");
    expect(resumedHistory).toContain("reply: hello");

    const parallel = await runCli(env.home, ["plugin", "agent", "session", "send", session.id, "two requests", "--json"], {
      ...cli,
      mode: "parallel-approvals",
      input: "yes\nno\n",
    });
    expect(parallel.code).toBe(0);
    expect(parallel.stderr).toMatch(/Approve first\?[\s\S]+Approve second\?/);
    expect(JSON.parse(parallel.stdout).text).toEqual("[true,false]");

    const admin = await startCore({ home: env.home });
    try {
      admin.permissions.createUser("cli-transfer-target");
    } finally {
      await admin.stop();
    }
    const transferred = await runCli(env.home, [
      "plugin", "agent", "session", "transfer", session.id, "cli-transfer-target", "--json",
    ], cli);
    expect(transferred).toMatchObject({ code: 0, signal: null, stderr: "" });
    expect(JSON.parse(transferred.stdout)).toMatchObject({
      id: session.id,
      ownerUserId: "cli-transfer-target",
      approvalMode: "manual",
    });
  } finally {
    await env.dispose();
  }
}, 30_000);

test("Core CLI interrupts an active Agent turn and returns an operational status", async () => {
  const env = await createCliHome({ projectWrite: true });
  const cli = { fakeLog: env.fakeLog, root: env.root };
  try {
    const projectResult = await runCli(env.home, [
      "plugin", "agent", "project", "create", "--name", "interrupt", "--workspace", env.root,
      "--provider", providerName, "--model", modelName, "--json",
    ], cli);
    const project = JSON.parse(projectResult.stdout) as Project;
    const sessionResult = await runCli(env.home, ["plugin", "agent", "session", "create", "--project", project.id, "--json"], cli);
    const session = JSON.parse(sessionResult.stdout) as Session;
    const running = startCli(env.home, ["plugin", "agent", "session", "send", session.id, "wait"], { ...cli, mode: "hang" });
    await waitForLog(env.fakeLog);
    running.child.kill("SIGINT");
    const result = await running.result;
    expect(result.code).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.stderr).toContain("cancelled");
  } finally {
    await env.dispose();
  }
}, 30_000);

test("session create makes a default project and model from the current directory", async () => {
  const env = await createCliHome({ projectWrite: true });
  const cli = { fakeLog: env.fakeLog, root: env.root, cwd: env.root };
  try {
    const configured = await runCli(env.home, ["config", "set", "windline-agent", "defaultApprovalMode", '"auto"'], cli);
    expect(configured.code).toBe(0);
    const created = await runCli(env.home, [
      "plugin", "agent", "session", "create", "--provider", providerName, "--model", modelName, "--approval-mode", "restricted", "--json",
    ], cli);
    expect(created).toMatchObject({ code: 0, signal: null, stderr: "" });
    const session = JSON.parse(created.stdout) as Session;
    expect(session.ownerUserId).toBe("root");
    expect(session.approvalMode).toBe("restricted");
    const inherited = await runCli(env.home, ["plugin", "agent", "session", "create", "--json"], cli);
    expect(inherited.code).toBe(0);
    expect(JSON.parse(inherited.stdout).approvalMode).toBe("auto");
    const changed = await runCli(env.home, [
      "plugin", "agent", "session", "approvals", session.id, "auto", "--json",
    ], cli);
    expect(changed.code).toBe(0);
    expect(JSON.parse(changed.stdout).approvalMode).toBe("auto");

    const projects = await runCli(env.home, ["plugin", "agent", "project", "list", "--json"], cli);
    const [project] = JSON.parse(projects.stdout) as Project[];
    expect(project).toMatchObject({ workspaceDir: env.root, defaultModel: { provider: providerName, model: modelName } });
    expect(session.projectId).toBe(project.id);

    const sent = await runCli(env.home, ["plugin", "agent", "session", "send", session.id, "default model works"], cli);
    expect(sent).toMatchObject({ code: 0, signal: null, stdout: "reply: default model works\n", stderr: "" });
  } finally {
    await env.dispose();
  }
}, 30_000);

test("session create does not choose a project from an unrelated directory", async () => {
  const env = await createCliHome({ projectWrite: true });
  const unrelatedWorkspace = join(env.root, "unrelated-workspace");
  const currentWorkspace = join(env.root, "current-workspace");
  await mkdir(unrelatedWorkspace);
  await mkdir(currentWorkspace);
  const cli = { fakeLog: env.fakeLog, root: env.root };
  try {
    const unrelated = await runCli(env.home, [
      "plugin", "agent", "project", "create", "--name", "unrelated", "--workspace", unrelatedWorkspace,
      "--provider", providerName, "--model", modelName, "--json",
    ], cli);
    const unrelatedProject = JSON.parse(unrelated.stdout) as Project;

    const created = await runCli(env.home, [
      "plugin", "agent", "session", "create", "--provider", providerName, "--model", modelName, "--json",
    ], { ...cli, cwd: currentWorkspace });
    expect(created).toMatchObject({ code: 0, signal: null, stderr: "" });
    const session = JSON.parse(created.stdout) as Session;

    const listed = await runCli(env.home, ["plugin", "agent", "project", "list", "--json"], cli);
    const projects = JSON.parse(listed.stdout) as Project[];
    const currentProject = projects.find(({ id }) => id === session.projectId);
    expect(session.projectId).not.toBe(unrelatedProject.id);
    expect(currentProject).toMatchObject({
      workspaceDir: currentWorkspace,
      defaultModel: { provider: providerName, model: modelName },
    });
    expect(projects).toHaveLength(2);
  } finally {
    await env.dispose();
  }
}, 30_000);

test("piped JSON resume declines interactions without consuming the next message", async () => {
  const env = await createCliHome({ projectWrite: true });
  const cli = { fakeLog: env.fakeLog, root: env.root };
  try {
    const projectResult = await runCli(env.home, [
      "plugin", "agent", "project", "create", "--name", "resume", "--workspace", env.root,
      "--provider", providerName, "--model", modelName, "--json",
    ], cli);
    const project = JSON.parse(projectResult.stdout) as Project;
    const sessionResult = await runCli(env.home, ["plugin", "agent", "session", "create", "--project", project.id, "--json"], cli);
    const session = JSON.parse(sessionResult.stdout) as Session;

    const resumed = await runCli(env.home, ["plugin", "agent", "session", "resume", session.id, "--json"], {
      ...cli,
      input: "start action\nyes\n",
      mode: "approval",
    });
    expect(resumed.code).toBe(0);
    expect(resumed.signal).toBeNull();
    expect(resumed.stderr).toContain("Declined Agent interaction during piped session resume");
    expect(resumed.stderr).not.toContain("Approve the fixture action?");
    const turns = resumed.stdout.trim().split("\n").map((line) => JSON.parse(line) as { text: string; outcome: string });
    expect(turns).toEqual([
      expect.objectContaining({ outcome: "completed", text: "approved: false" }),
      expect.objectContaining({ outcome: "completed", text: "reply: yes" }),
    ]);
  } finally {
    await env.dispose();
  }
}, 30_000);

test("project config reaches downstream calls across restarts and null restores inheritance", async () => {
  const env = await createCliHome({ projectWrite: true });
  const cli = (...args: string[]) => runCli(env.home, ["plugin", "agent", ...args, "--json"], env);
  const makeSession = async (name: string) => {
    const result = await cli("project", "create", "--name", name, "--workspace", env.root,
      "--provider", providerName, "--model", modelName);
    const project = JSON.parse(result.stdout) as Project;
    const session = await cli("session", "create", "--project", project.id);
    return JSON.parse(session.stdout) as Session;
  };
  try {
    const a = await makeSession("A");
    const b = await makeSession("B");
    const config = (...args: string[]) => cli("project", "config", a.projectId, providerName, ...args);
    const send = async (session: Session) => {
      const result = await cli("session", "send", session.id, "hi");
      expect(result).toMatchObject({ code: 0, stderr: "" });
      return JSON.parse(result.stdout).text;
    };
    await env.grant(`config.plugins.${providerName}.read`);
    const patch = JSON.stringify({ prefix: "scoped: " });
    expect((await config(patch)).code).toBe(1);
    await env.grant(`config.plugins.${providerName}.override`);
    expect(await config(patch)).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse((await config()).stdout)).toEqual({ prefix: "scoped: " });
    expect(await send(a)).toBe("scoped: hi");
    expect(await send(b)).toBe("reply: hi");
    expect((await config('{"prefix":null}')).code).toBe(0);
    expect(await send(a)).toBe("reply: hi");
  } finally {
    await env.dispose();
  }
}, 30_000);

test("interactive menu, per-command help, and partial prompts dispatch the same argv commands", async () => {
  const projects: Project[] = [{
    id: "proj_1", name: "Demo", workspaceDir: "/tmp/demo",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", defaultModel: { provider: "p", model: "m" },
  }];
  const sessions: Session[] = [{
    id: "sess_1", projectId: "proj_1", title: "Planning", ownerUserId: "root", caller: "plugin:windline-ui",
    status: "active", approvalMode: "manual", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  }];
  const updated: Array<{ id: string; approvalMode: string }> = [];
  const transferred: Array<{ id: string; newOwnerUserId: string; delegation: string }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const answers: (string | boolean)[] = [
    "project", "list",
    "sess_1", "bypass", false,
    "sess_1", "auto",
    "sess_1", "alice", false,
    "sess_1", "alice", true,
  ];
  const prompts: CliPrompts = {
    async select(_message, options) {
      const next = String(answers.shift());
      expect(options.map((o) => String(o.value))).toContain(next);
      return next as never;
    },
    async multiselect() { return []; },
    async text() { return String(answers.shift()); },
    async password() { return ""; },
    async confirm() { return answers.shift() === true; },
  };
  const cli = createPluginCliHost({ interactive: true, io, prompts });
  let signedUserId = "root";
  const invocation: PluginRunInvocation = {
    args: [],
    userId: "root",
    token: "tok",
    cli,
    context: {
      name: "windline-agent",
      tokens: {
        signDelegation: () => ({ id: "d1", delegation: "del", userId: signedUserId, plugin: "windline-agent", issuedAt: 1, expiresAt: 2 }),
      },
    } as unknown as PluginContext,
  };
  const dispatch = async <T>(method: string, ...values: unknown[]): Promise<T> => {
    if (method === "listProjects") return projects as T;
    if (method === "listSessions") return { sessions } as T;
    if (method === "updateSession") {
      const [id, patch] = values as [string, { approvalMode: string }];
      updated.push({ id, approvalMode: patch.approvalMode });
      return { ...sessions[0], approvalMode: patch.approvalMode } as T;
    }
    if (method === "transferSession") {
      const [id, newOwnerUserId, auth] = values as [string, string, { delegation: string }];
      transferred.push({ id, newOwnerUserId, delegation: auth.delegation });
      return { ...sessions[0], ownerUserId: newOwnerUserId } as T;
    }
    throw new Error(`Unexpected dispatch: ${method}`);
  };

  expect(await runAgentCli({ ...invocation, args: ["--help"] }, dispatch)).toBe(0);
  expect(out[0]).toContain("Windline Agent  windline plugin agent <command> [options]");
  expect(out[0]).toContain("Projects");
  expect(out[0]).toContain("Sessions");

  expect(await runAgentCli({ ...invocation, args: ["session", "send", "--help"] }, dispatch)).toBe(0);
  expect(out.at(-1)).toContain("windline plugin agent session  Create, send to or resume sessions");
  expect(out.at(-1)).toContain("windline plugin agent session send <session-id> <message> [--json]");
  expect(await runAgentCli({ ...invocation, args: ["session", "transfer", "--help"] }, dispatch)).toBe(0);
  expect(out.at(-1)).toContain("windline plugin agent session transfer <session-id> <user-id> [--json]");

  // Bare interactive run selects project -> list
  expect(await runAgentCli({ ...invocation, args: [] }, dispatch)).toBe(0);
  expect(out.at(-1)).toContain("proj_1");

  // Partial session approvals with declined bypass confirmation makes no change
  expect(await runAgentCli({ ...invocation, args: ["session", "approvals"] }, dispatch)).toBe(0);
  expect(updated).toEqual([]);

  // Partial session approvals with auto applies update
  expect(await runAgentCli({ ...invocation, args: ["session", "approvals"] }, dispatch)).toBe(0);
  expect(updated).toEqual([{ id: "sess_1", approvalMode: "auto" }]);

  // Only confirmed interactive transfers reach the same dispatch as argv.
  expect(await runAgentCli({ ...invocation, args: ["session", "transfer"] }, dispatch)).toBe(0);
  expect(transferred).toEqual([]);
  expect(await runAgentCli({ ...invocation, args: ["session", "transfer"] }, dispatch)).toBe(0);
  expect(transferred).toEqual([{ id: "sess_1", newOwnerUserId: "alice", delegation: "del" }]);
  expect(out.at(-1)).toBe("Transferred session sess_1 to alice.");

  // JSON output is the updated Session returned by transferSession.
  expect(await runAgentCli({ ...invocation, args: ["session", "transfer", "sess_1", "bob", "--json"] }, dispatch)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({ id: "sess_1", ownerUserId: "bob" });
  expect(transferred.at(-1)).toEqual({ id: "sess_1", newOwnerUserId: "bob", delegation: "del" });

  // Root cannot be a destination, and a non-root invocation cannot transfer.
  const callsBeforeRejectedTransfers = transferred.length;
  expect(await runAgentCli({ ...invocation, args: ["session", "transfer", "sess_1", "root"] }, dispatch)).toBe(1);
  expect(err.at(-1)).toContain("destination user must not be root");
  signedUserId = "alice";
  expect(await runAgentCli({ ...invocation, userId: "alice", args: ["session", "transfer", "sess_1", "bob"] }, dispatch)).toBe(1);
  expect(err.at(-1)).toContain("Only root can transfer session ownership");
  expect(transferred).toHaveLength(callsBeforeRejectedTransfers);
  expect(answers).toHaveLength(0);
});

test("Agent setup uses the catalog and saves safe defaults only after confirmation", async () => {
  const fixture = await createCliHome();
  try {
    const path = join(fixture.home, "config.toml");
    const original = '[windline-agent]\nhiddenTools = ["fixture/tool"]\n';
    await writeFile(path, original);
    const core = await startCore({ home: fixture.home, cliInvocation: true });
    try {
      const output: string[] = [];
      const io = { out: (line: string) => output.push(line), err: (line: string) => output.push(line) };
      const unexpected = async () => { throw new Error("Unexpected prompt"); };
      const answers: (string | boolean)[] = [];
      const prompts: CliPrompts = {
        async select(_, choices) {
          const answer = answers.shift();
          const choice = choices.find(item => item.value === answer || item.hint === answer);
          if (!choice) throw new Error(`Missing catalog choice ${answer}`);
          return choice.value;
        },
        async text() { throw new PromptCancelled("Cancelled."); },
        multiselect: unexpected, password: unexpected,
        async confirm(_, initial) {
          expect(initial).toBe(false);
          expect(output.at(-1)).toContain(`${providerName}/${modelName}`);
          expect(output.at(-1)).toContain("manual");
          return answers.shift() === true;
        },
      };
      const terminal = createPluginCliHost({ interactive: true, io, prompts });
      const pipe = createPluginCliHost({ interactive: false, io, prompts });
      const run = (args: string[], host = terminal) => core.runPlugin("windline-agent", args, host);
      expect(await run(["setup", "--help"], pipe)).toBe(0);
      expect(output.at(-1)).toContain("windline plugin agent setup");
      expect(await run(["setup"], pipe)).toBe(2);
      expect(await run(["setup", "--json"])).toBe(2);
      const account = "agent-cli-service";
      const read = "config.plugins.windline-agent.read";
      const write = "config.plugins.windline-agent.write";
      expect(await run(["setup"])).toBe(1);
      expect(output.at(-1)).toContain(`windline permission grant "${account}" ${read} ${write}`);
      expect(core.permissions.getUserPermissions(account).allow).not.toContain(read);
      expect(core.permissions.getUserPermissions(account).allow).not.toContain(write);
      core.permissions.grantUserPermission(account, read);
      core.permissions.denyUserPermission(account, write);
      expect(await run(["setup"])).toBe(1);
      expect(output.at(-1)).toContain(`windline permission grant "${account}" ${write}`);
      expect(output.at(-1)).not.toContain(read);
      expect(output.at(-1)).toContain("Existing denies still take precedence");
      expect(core.permissions.getUserPermissions(account).deny).toContain(write);
      expect(await readFile(path, "utf8")).toBe(original);
      core.permissions.removeUserDeny(account, write);
      core.permissions.grantUserPermission(account, write);

      answers.push("manual");
      expect(await run(["setup"])).toBe(130);
      answers.push(`${providerName}/${modelName}`, false);
      expect(await run(["setup"])).toBe(0);
      expect(await readFile(path, "utf8")).toBe(original);

      answers.push("setup", `${providerName}/${modelName}`, true);
      expect(await run([])).toBe(0);
      expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({
        "windline-agent": {
          defaultModel: { provider: providerName, model: modelName },
          defaultApprovalMode: "manual", queueMode: "queue", hiddenTools: ["fixture/tool"],
        },
      });
      expect(output.at(-1)).toContain("windline plugin reload agent");
      expect(answers).toEqual([]);
      expect(await readFile(fixture.fakeLog, "utf8")).toBe("");
    } finally { await core.stop(); }
  } finally { await fixture.dispose(); }
});

test("Agent setup supports manual model IDs and preserves explicit policies when the catalog is unavailable", async () => {
  const fixture = await createCliHome();
  try {
    for (const operation of ["read", "write"]) await fixture.grant(`config.plugins.windline-agent.${operation}`);
    const path = join(fixture.home, "config.toml");
    const original = '[windline-agent]\nqueueMode = "interrupt"\ndefaultApprovalMode = "restricted"\n';
    await writeFile(path, original);
    const core = await startCore({ home: fixture.home, cliInvocation: true });
    try {
      core.permissions.revokeUserPermission("agent-cli-service", `inference.providers.${providerName}.run`);
      const output: string[] = [];
      const unexpected = async () => { throw new Error("Unexpected prompt"); };
      const answers = ["manual-provider", "namespace/manual-model"];
      const cli = createPluginCliHost({ interactive: true, io: {
        out: line => output.push(line), err: line => output.push(line),
      }, prompts: {
        select: unexpected, multiselect: unexpected, password: unexpected,
        async text() { return answers.shift()!; },
        async confirm(_, initial) { expect(initial).toBe(false); return true; },
      } });
      expect(await core.runPlugin("windline-agent", ["setup"], cli)).toBe(0);
      expect(output.join("\n")).toContain("The model catalog has no available choices");
      expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({
        "windline-agent": {
          defaultModel: { provider: "manual-provider", model: "namespace/manual-model" },
          defaultApprovalMode: "restricted", queueMode: "interrupt",
        },
      });
      expect(answers).toEqual([]);
    } finally { await core.stop(); }
  } finally { await fixture.dispose(); }
});
