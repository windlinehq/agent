import { configPermissions, type ConfigPatch, type PluginRunInvocation } from "@windline/sdk";

export function projectContextId(projectId: string): string {
  return `project:${projectId}`;
}

/** Agent owns the layer. The CLI user and the Agent service must both have the relevant grants. */
export async function projectConfig(
  { context, token }: PluginRunInvocation,
  projectId: string,
  plugin: string,
  patch?: ConfigPatch,
) {
  if (!context.config.createContext) throw new Error("Project config requires Core with SDK 0.3.2 or later.");
  const id = projectContextId(projectId);
  const requireAccess = () => {
    const permissions = [configPermissions.read(plugin)];
    if (patch) permissions.push("agent.projects.write", configPermissions.override(plugin));
    for (const permission of permissions) {
      if (!context.permissions.check({ token, permission }).allowed) {
        throw new Error(`Missing permission ${permission}.`);
      }
    }
  };
  requireAccess();
  const layer = patch
    ? await context.config.createContext({ id, persistent: true })
    : await context.config.getContext(id);
  if (layer && patch) {
    requireAccess();
    await layer.patch(plugin, patch);
  }
  requireAccess();
  return layer?.overrides[plugin] ?? {};
}
