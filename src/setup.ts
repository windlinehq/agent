import type { ConfigOption, ConfigPatch, ModelRef, PluginCliHost, PluginRunInvocation } from "@windline/sdk";
import { configPermissions } from "@windline/sdk";
import { modelKey, readAgentConfig } from "./config.js";

const sameModel = (a: ModelRef, b: ModelRef | undefined) => a.provider === b?.provider && a.model === b.model;

function modelLabel(ref: ModelRef): string {
  const options = [ref.effort && `${ref.effort} effort`, ref.fast === true && "fast mode"].filter(Boolean);
  return modelKey(ref.provider, ref.model) + (options.length ? ` (${options.join(", ")})` : "");
}

async function chooseModel(cli: PluginCliHost, catalog: readonly ConfigOption[], saved?: ModelRef): Promise<ModelRef> {
  const models = catalog.flatMap(({ value, label, disabled }) => {
    if (disabled || !value || typeof value !== "object" || !("provider" in value) || !("model" in value) ||
        typeof value.provider !== "string" || !value.provider.trim() || typeof value.model !== "string" || !value.model.trim()) return [];
    const ref = { provider: value.provider, model: value.model };
    return sameModel(ref, saved) ? [] : [{ ref, label }];
  });
  if (!catalog.length) cli.io.out("The model catalog has no available choices. You can enter model IDs manually.");
  if (saved || models.length) {
    const choice = await cli.prompts.select("Default model", [
      ...(saved ? [{ value: "keep", label: `Keep ${modelLabel(saved)}` }] : []),
      ...models.map(({ ref, label }, i) => ({ value: String(i), label, hint: modelLabel(ref) })),
      { value: "manual", label: "Enter provider and model IDs" },
    ], true);
    if (choice === "keep" && saved) return saved;
    if (choice !== "manual") return models[Number(choice)]!.ref;
  }
  const provider = await cli.prompts.text("Inference provider plugin name", { placeholder: saved?.provider ?? "windline-provider" });
  const model = await cli.prompts.text("Model ID", { placeholder: saved?.model ?? "model-id" });
  const ref = { provider, model };
  return saved && sameModel(ref, saved) ? saved : ref;
}

export async function setupAgent({ context, token, userId }: PluginRunInvocation, cli: PluginCliHost): Promise<number> {
  if (userId !== "root") throw new Error("Run setup from the local Windline CLI.");
  const principal = `plugin:${context.name}`;
  const account = context.permissions.resolvePrincipal(principal);
  if (account !== null) {
    const missing = [configPermissions.read(context.name), configPermissions.write(context.name)]
      .filter(permission => !context.permissions.check({ userId: account, permission }).allowed);
    if (missing.length) {
      const id = JSON.stringify(account);
      throw new Error(`Agent setup requires ${missing.join(" and ")} for ${principal}, bound to ${id}. ` +
        `Review its access with windline permission list ${id}. ` +
        `If you choose to authorize setup, add missing grants with windline permission grant ${id} ${missing.join(" ")}. ` +
        "Existing denies still take precedence.");
    }
  }
  const current = await context.config.describe(token, context.name);
  if (!current.writable) throw new Error("Agent configuration is read-only for this CLI invocation.");

  const { defaultModel, defaultApprovalMode, queueMode } = readAgentConfig(current.values);
  const model = await chooseModel(cli, current.options?.modelRefs ?? [], defaultModel);
  const patch: ConfigPatch = {
    ...(!sameModel(model, defaultModel) ? { defaultModel: { ...model } } : {}),
    ...(current.values.queueMode === undefined ? { queueMode } : {}),
    ...(current.values.defaultApprovalMode === undefined ? { defaultApprovalMode } : {}),
  };
  if (!Object.keys(patch).length) {
    cli.io.out("Agent settings are already saved.");
    return 0;
  }
  cli.io.out(cli.keyValues([
    ["Default model", cli.terminalLine(modelLabel(model))],
    ["Queued messages", queueMode === "queue" ? "Wait for the active turn" : "Interrupt the active turn"],
    ["New session approvals", defaultApprovalMode],
  ]));
  if (!await cli.prompts.confirm("Save these Agent settings?", false)) return 0;
  await context.config.patch(token, context.name, current.revision, patch);
  cli.io.out("Saved. Run windline plugin reload agent to apply changes, or start the runtime.");
  return 0;
}
