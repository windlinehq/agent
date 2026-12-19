import { expect, test } from "bun:test";
import type { CreateProjectInput, UpdateProjectPatch } from "@windline/sdk";
import { AgentStore } from "../src/store";
import { ownerProof, surface, withAgent } from "./fixture";

// Exercise the new wire field with the currently published 0.2.0 types.
const patch = (icon: unknown) => ({ icon } as UpdateProjectPatch);

const icon = {
  mimeType: "image/svg+xml",
  data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>').toString("base64"),
} as const;

test("project icons survive edits and reloads and can be replaced or cleared independently", async () => {
  await withAgent(async ({ scope, dataDir }) => {
    const input = { name: "Art", workspaceDir: dataDir, icon, ...ownerProof };
    const project = await scope.createProject(surface, input);
    expect(project).toMatchObject({ icon });
    const edited = await scope.updateProject(surface, project.id, { metadata: { color: "green" } }, ownerProof);
    expect(edited).toMatchObject({ icon });
    const replacement = { ...icon, monochrome: true };
    await scope.updateProject(surface, project.id, patch(replacement), ownerProof);
    expect(await scope.listProjects(surface, ownerProof)).toContainEqual(expect.objectContaining({ icon: replacement }));
    const reopened = await AgentStore.open(dataDir);
    try {
      expect(reopened.getProject(project.id)?.icon).toEqual(replacement);
    } finally {
      reopened.close();
    }
    await scope.updateProject(surface, project.id, patch(null), ownerProof);
    const cleared = await scope.getProject(surface, project.id, ownerProof);
    expect(cleared).not.toHaveProperty("icon");
    expect(cleared?.metadata).toEqual({ color: "green" });
  });
});

test("project icon validation rejects URLs, invalid encodings, unsupported types and oversized data", async () => {
  await withAgent(async ({ scope, dataDir }) => {
    const input = { name: "Art", workspaceDir: dataDir, ...ownerProof };
    const project = await scope.createProject(surface, input);
    for (const invalid of [
      "https://example.org/x", { ...icon, data: "!!!" }, { ...icon, data: "" },
      { ...icon, mimeType: "text/html" }, { ...icon, monochrome: 1 },
      { ...icon, data: Buffer.alloc(65_537).toString("base64") },
    ]) {
      const bad = { ...input, icon: invalid } as unknown as CreateProjectInput;
      await expect(scope.createProject(surface, bad)).rejects.toThrow("project icon");
      await expect(scope.updateProject(surface, project.id, patch(invalid), ownerProof)).rejects.toThrow("project icon");
    }
    expect(await scope.listProjects(surface, ownerProof)).toEqual([project]);
  });
});
