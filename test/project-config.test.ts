import { expect, test } from "bun:test";
import { ConfigValidationError, configPermissions, isConfigValidationError } from "@windline/sdk";
import type { AgentScopeProvider, ConfigPatch } from "@windline/sdk-dev";
import { model, ownerProof, surface, withAgent } from "./fixture";

const target = "project-config-target";
const otherTarget = "project-config-other";

function getProjectConfig(scope: AgentScopeProvider, projectId: string, plugin: string) {
  const method = scope.getProjectConfig;
  if (!method) throw new Error("Agent provider does not implement getProjectConfig.");
  return method(surface, projectId, plugin, ownerProof);
}

function patchProjectConfig(
  scope: AgentScopeProvider,
  projectId: string,
  plugin: string,
  revision: number | null,
  patch: ConfigPatch,
) {
  const method = scope.patchProjectConfig;
  if (!method) throw new Error("Agent provider does not implement patchProjectConfig.");
  return method(surface, projectId, plugin, revision, patch, ownerProof);
}

const editableGrants = [
  "agent.projects.read",
  "agent.projects.write",
  configPermissions.read(target),
  configPermissions.override(target),
  configPermissions.read(otherTarget),
  configPermissions.override(otherTarget),
  configPermissions.read("windline-agent"),
  configPermissions.override("windline-agent"),
];

test("reads and patches only one plugin slice with a project-wide revision that persists", async () => {
  await withAgent(async ({ scope, reopen }) => {
    const project = await scope.createProject(surface, {
      name: "Project config test",
      workspaceDir: process.cwd(),
      defaultModel: model,
      ...ownerProof,
    });

    const empty = await getProjectConfig(scope, project.id, target);
    expect(empty).toEqual({ revision: null, overrides: {}, writable: true });

    const first = await patchProjectConfig(scope, project.id, target, empty.revision, { nested: { enabled: true } });
    expect(first).toEqual({ revision: 1, overrides: { nested: { enabled: true } }, writable: true });

    const otherEmpty = await getProjectConfig(scope, project.id, otherTarget);
    expect(otherEmpty).toEqual({ revision: 1, overrides: {}, writable: true });
    const other = await patchProjectConfig(scope, project.id, otherTarget, otherEmpty.revision, { onlyHere: "value" });
    expect(other).toEqual({ revision: 2, overrides: { onlyHere: "value" }, writable: true });

    const agentConfig = await getProjectConfig(scope, project.id, "windline-agent");
    const agentOverride = await patchProjectConfig(scope, project.id, "windline-agent", agentConfig.revision, {
      defaultModel: { provider: "inherited-provider", model: "inherited-model" },
    });
    expect(agentOverride.revision).toBe(3);
    expect(await scope.getProject(surface, project.id, ownerProof)).toMatchObject({ defaultModel: model });
    expect(await scope.listProjects(surface, ownerProof)).toContainEqual(expect.objectContaining({ id: project.id, defaultModel: model }));

    const targetAgain = await getProjectConfig(scope, project.id, target);
    expect(targetAgain).toEqual({ revision: 3, overrides: { nested: { enabled: true } }, writable: true });
    expect(targetAgain.overrides).not.toHaveProperty("onlyHere");

    const restartedScope = await reopen();
    expect(await getProjectConfig(restartedScope, project.id, target)).toEqual(targetAgain);
    expect(await getProjectConfig(restartedScope, project.id, otherTarget)).toEqual({
      revision: 3, overrides: { onlyHere: "value" }, writable: true,
    });
  }, {}, {
    userGrants: { "owner-user": editableGrants },
    principalGrants: {
      "plugin:windline-agent": [configPermissions.override(target), configPermissions.override(otherTarget)],
    },
  });
});

test("requires project and config read permission and an existing project", async () => {
  await withAgent(async ({ scope }) => {
    const project = await scope.createProject(surface, { name: "Read checks", workspaceDir: process.cwd(), ...ownerProof });
    await expect(getProjectConfig(scope, project.id, target)).rejects.toThrow("agent.projects.read");
  }, {}, { userGrants: { "owner-user": ["agent.projects.write", configPermissions.read(target)] } });

  await withAgent(async ({ scope }) => {
    const project = await scope.createProject(surface, { name: "Config read check", workspaceDir: process.cwd(), ...ownerProof });
    await expect(getProjectConfig(scope, project.id, target)).rejects.toThrow(configPermissions.read(target));
  }, {}, { userGrants: { "owner-user": ["agent.projects.read", "agent.projects.write"] } });

  await withAgent(async ({ scope }) => {
    await expect(getProjectConfig(scope, "missing-project", target)).rejects.toThrow("Project \"missing-project\" was not found.");
  }, {}, {
    userGrants: { "owner-user": ["agent.projects.read", configPermissions.read(target)] },
  });
});

test("reports read-only access and requires project write, caller override, and Agent service override to edit", async () => {
  const noProjectWrite = ["agent.projects.read", "agent.projects.write", configPermissions.read(target)];
  await withAgent(async ({ scope }) => {
    const project = await scope.createProject(surface, { name: "Write checks", workspaceDir: process.cwd(), ...ownerProof });
    noProjectWrite.splice(noProjectWrite.indexOf("agent.projects.write"), 1);
    const result = await getProjectConfig(scope, project.id, target);
    expect(result.writable).toBe(false);
    await expect(patchProjectConfig(scope, project.id, target, result.revision, { key: "value" })).rejects.toThrow("agent.projects.write");
  }, {}, {
    userGrants: { "owner-user": noProjectWrite },
  });

  await withAgent(async ({ scope }) => {
    const project = await scope.createProject(surface, { name: "Caller override check", workspaceDir: process.cwd(), ...ownerProof });
    const result = await getProjectConfig(scope, project.id, target);
    expect(result.writable).toBe(false);
    await expect(patchProjectConfig(scope, project.id, target, result.revision, { key: "value" })).rejects.toThrow(configPermissions.override(target));
  }, {}, {
    userGrants: { "owner-user": ["agent.projects.read", "agent.projects.write", configPermissions.read(target)] },
    principalGrants: { "plugin:windline-agent": [configPermissions.override(target)] },
  });

  await withAgent(async ({ scope }) => {
    const project = await scope.createProject(surface, { name: "Service override check", workspaceDir: process.cwd(), ...ownerProof });
    const result = await getProjectConfig(scope, project.id, target);
    expect(result.writable).toBe(false);
    await expect(patchProjectConfig(scope, project.id, target, result.revision, { key: "value" }))
      .rejects.toThrow("Permission denied for contextual config override.");
    expect(await getProjectConfig(scope, project.id, target)).toMatchObject({ revision: null, overrides: {} });
  }, {}, { userGrants: { "owner-user": editableGrants } });
});

test("project-wide stale revisions reject edits, including concurrent first edits", async () => {
  await withAgent(async ({ scope }) => {
    const project = await scope.createProject(surface, { name: "Revision checks", workspaceDir: process.cwd(), ...ownerProof });
    const initial = await getProjectConfig(scope, project.id, target);
    const [first, second] = await Promise.allSettled([
      patchProjectConfig(scope, project.id, target, null, { first: "writer" }),
      patchProjectConfig(scope, project.id, target, null, { second: "writer" }),
    ]);
    expect([first.status, second.status].filter((status) => status === "fulfilled")).toHaveLength(1);
    const rejected = first.status === "rejected" ? first.reason : second.status === "rejected" ? second.reason : undefined;
    expect(rejected).toBeDefined();
    expect(String(rejected)).toMatch(/stale/i);

    const saved = await getProjectConfig(scope, project.id, target);
    expect(saved.revision).toBe(1);
    await expect(patchProjectConfig(scope, project.id, otherTarget, initial.revision, { key: "value" }))
      .rejects.toThrow(/stale/i);
    const other = await patchProjectConfig(scope, project.id, otherTarget, saved.revision, { key: "value" });
    expect(other.revision).toBe(2);
  }, {}, {
    userGrants: { "owner-user": editableGrants },
    principalGrants: {
      "plugin:windline-agent": [configPermissions.override(target), configPermissions.override(otherTarget)],
    },
  });
});

test("passes safe config validation errors through to scope callers", async () => {
  await withAgent(async ({ scope }) => {
    const project = await scope.createProject(surface, { name: "Validation check", workspaceDir: process.cwd(), ...ownerProof });
    const initial = await getProjectConfig(scope, project.id, target);
    let failure: unknown;
    try {
      await patchProjectConfig(scope, project.id, target, initial.revision, { invalid: true });
    } catch (error) {
      failure = error;
    }
    expect(isConfigValidationError(failure)).toBe(true);
    expect(failure).toMatchObject({ code: "CONFIG_VALIDATION_FAILED", message: "Choose a supported project value." });
    expect(await getProjectConfig(scope, project.id, target)).toMatchObject({ revision: null, overrides: {} });
  }, {}, {
    userGrants: { "owner-user": editableGrants },
    principalGrants: { "plugin:windline-agent": [configPermissions.override(target)] },
    validateProjectConfigPatch() {
      throw new ConfigValidationError("Choose a supported project value.");
    },
  });
});
