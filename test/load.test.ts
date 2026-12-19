import { expect, test } from "bun:test";
import { copyFile, cp, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startCore } from "@windline/core";
import { discardTemporaryDirectory } from "./cleanup";

async function installAgent(home: string): Promise<void> {
  const pluginDir = join(home, "plugins", "windline-agent");
  await mkdir(pluginDir, { recursive: true });
  await copyFile(new URL("../windline.json", import.meta.url), join(pluginDir, "windline.json"));
  await cp(new URL("../src/", import.meta.url), join(pluginDir, "src"), { recursive: true });
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  await symlink(join(repoRoot, "node_modules"), join(pluginDir, "node_modules"), "dir");
}

test("loads windline-agent and registers its scopes", async () => {
  const home = await mkdtemp(join(tmpdir(), "windline-agent-"));
  try {
    await installAgent(home);

    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["windline-agent"]);
      expect(core.providers("agent@1")).toEqual(["windline-agent"]);
      expect(core.providers("settings@1")).toEqual(["windline-agent"]);
    } finally {
      await core.stop();
    }
  } finally {
    discardTemporaryDirectory(home);
  }
});

test("a delegated surface can create a project and send a titled interruption through agent@1", async () => {
  const home = await mkdtemp(join(tmpdir(), "windline-agent-"));
  try {
    await installAgent(home);
    const surfaceDir = join(home, "plugins", "test-surface");
    await mkdir(surfaceDir, { recursive: true });
    await writeFile(join(surfaceDir, "windline.json"), JSON.stringify({
      name: "test-surface", entry: "index.js", require: ["agent@1"],
    }));
    await writeFile(join(surfaceDir, "index.js"), `
      export default {
        init() {},
        async run({ args: [delegation, workspaceDir], context }) {
          const project = await context.scope("agent@1").call("createProject", {
            name: "Example project", workspaceDir, delegation,
          });
          const agent = context.scope("agent@1");
          const session = await agent.call("createSession", { projectId: project.id, delegation });
          const missing = await agent.call("getMessageFile", session.id, "missing", "missing", { delegation });
          const sent = await agent.call("sendInterruption", {
            sessionId: session.id, title: "Build ready", content: "Artifacts uploaded.", delegation,
          });
          const [notice] = await agent.call("getSessionMessages", session.id, { delegation });
          return project.name === "Example project" && missing === null && notice.id === sent.messageId &&
            notice.interruption.title === "Build ready" && notice.interruption.content === "Artifacts uploaded." ? 0 : 1;
        },
      };
    `);
    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      const user = core.permissions.createUser("test-member");
      core.permissions.grantUserPermission(user.id, "agent.projects.write");
      core.permissions.grantUserPermission(user.id, "agent.sessions.create");
      const { token } = core.tokens.mint({ userId: user.id });
      const { delegation } = core.tokens.signDelegation({
        token, plugin: "windline-agent", permissions: ["agent.projects.write", "agent.sessions.create"],
      });
      expect(await core.runPlugin("test-surface", [delegation, home])).toBe(0);
    } finally {
      await core.stop();
    }
  } finally {
    discardTemporaryDirectory(home);
  }
});

test("core rejects an agent config slice with a delivery mode outside the SDK", async () => {
  const home = await mkdtemp(join(tmpdir(), "windline-agent-"));
  try {
    await installAgent(home);
    await writeFile(join(home, "config.toml"), '[windline-agent]\nqueueMode = "steer"\n');
    const core = await startCore({ home });
    try {
      expect(core.providers("agent@1")).toEqual([]);
      expect(JSON.stringify(core.rejected)).toContain("queueMode");
    } finally {
      await core.stop();
    }
  } finally {
    discardTemporaryDirectory(home);
  }
});
