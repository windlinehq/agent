import { expect, test } from "bun:test";
import type { ConfigRecord, ModelInfo } from "@windline/sdk";
import { describeAgentConfig, validateAgentConfig } from "../src/config.js";
import { controlledInference, createSession, model, ownerProof, send, surface, toolProvider, withAgent } from "./fixture";

const catalogModel = {
  provider: model.provider,
  id: model.model,
  label: "Catalog model",
  supportsTools: true,
} satisfies ModelInfo;

test("config descriptions provide permission-checked model and operator-exposed tool options", async () => {
  await withAgent(async ({ context }) => {
    const details = await describeAgentConfig(context, {
      userId: "owner-user",
      values: {
        exposedTools: ["visible/lookup"],
        hiddenTools: ["visible/lookup"],
        hiddenModels: [`${model.provider}/${model.model}`],
        modelCatalog: { custom: [{ ...catalogModel, id: "custom-model", label: "Custom model", efforts: ["max"], supportsFast: true }] },
      },
    });
    expect(details.options?.modelRefs).toEqual([{
      value: { provider: model.provider, model: "custom-model" },
      label: "Custom model", efforts: ["max"], supportsFast: true,
    }]);
    expect(details.options?.modelKeys).toContainEqual({
      value: `${model.provider}/${model.model}`, provider: model.provider, label: "Catalog model",
    });
    expect(details.options?.toolNames).toEqual([{ value: "visible/lookup", provider: "visible", label: "lookup" }]);
    expect(details.options).not.toHaveProperty("approvalTargets");

    const preview = await describeAgentConfig(context, {
      userId: "owner-user",
      values: {
        defaultModel: { ...model, effort: "high", fast: true },
        hiddenModels: [`${model.provider}/${model.model}`],
        modelCatalog: { overrides: [{ provider: model.provider, id: model.model, efforts: ["high", "low"] }] },
      },
    });
    expect(preview.options?.modelRefs).toEqual([{
      value: { ...model }, label: "Catalog model", efforts: ["low", "high"], supportsFast: false,
    }]);

    const denied = await describeAgentConfig(context, { userId: "other-user", values: {} });
    expect(denied.options?.modelRefs).toEqual([]);
  }, {
    [model.provider]: {
      async run() { return { reason: "stop", text: "unused" }; },
      async listModels() { return [catalogModel]; },
      async getCapabilities() {
        return {
          provider: model.provider, label: "Test provider", supportsStreaming: true,
          supportsTools: true, supportsStructuredOutput: true, supportsImages: true,
          canDisableNativeTools: true, nativeToolsDisabled: true, unmediatedNativeTools: [],
          triggersOwnCompaction: false, exposesCompactionBoundary: false,
        };
      },
    },
  }, {
    tools: {
      visible: toolProvider("visible", async () => ({ content: [] })),
      blocked: toolProvider("blocked", async () => ({ content: [] })),
    },
    userGrants: {
      "owner-user": ["inference.models.read", "inference.run", `inference.providers.${model.provider}.run`],
    },
    principalGrants: {
      "plugin:windline-agent": ["inference.models.read", "inference.run", `inference.providers.${model.provider}.run`],
    },
  });
});

test("active turns keep their committed config snapshot and later turns use new config", async () => {
  const controlled = controlledInference();
  let invocations = 0;
  const original = { defaultModel: { ...model } } satisfies ConfigRecord;
  await withAgent(async ({ scope, updateConfig }) => {
    const { session } = await createSession(scope, { selectedModel: null });
    const first = await send(scope, session.id, [{ type: "text", text: "first" }]);
    const firstCall = await controlled.waitForCall(0);
    expect(firstCall.request.model).toBe(model.model);
    expect(firstCall.request.handoff?.tools?.map(({ name }) => name)).toContain("lookup");

    await updateConfig({
      defaultModel: { provider: model.provider, model: "next-model" },
      hiddenTools: ["catalog/lookup"],
    });
    const lateToolCall = await firstCall.options.tools!.call("late-call", "lookup", {}, firstCall.options.signal!);
    expect(lateToolCall.isError).toBeFalsy();
    expect(invocations).toBe(1);
    firstCall.finish({ reason: "stop", text: "done" });
    await first.done;

    const second = await send(scope, session.id, [{ type: "text", text: "second" }]);
    const secondCall = await controlled.waitForCall(1);
    expect(secondCall.request.model).toBe("next-model");
    expect(secondCall.request.handoff?.tools?.map(({ name }) => name)).not.toContain("lookup");
    secondCall.finish({ reason: "stop", text: "done" });
    await second.done;
  }, { [model.provider]: controlled.provider }, {
    approveTools: true,
    config: original,
    tools: { catalog: toolProvider("catalog", async () => { invocations++; return { content: [] }; }) },
  });
});

test("config validation rejects invalid approval modes, delivery, discovery and duplicate custom models", () => {
  expect(() => validateAgentConfig({ defaultApprovalMode: "always" })).toThrow("default approval mode");
  expect(() => validateAgentConfig({ queueMode: "steer" } as unknown as ConfigRecord)).toThrow("queue mode");
  expect(() => validateAgentConfig({ discovery: { alwaysExpose: ["provider/bad*name"] } })).toThrow("discovery patterns");
  expect(() => validateAgentConfig({ modelCatalog: { custom: [catalogModel, catalogModel] } })).toThrow("Duplicate Agent custom model");
});

test("config invalidation retires an in-flight provider model discovery", async () => {
  const started = Promise.withResolvers<void>();
  const previous = Promise.withResolvers<ModelInfo[]>();
  const alternate = { ...catalogModel, id: "alternate-model", label: "Alternate model" };
  let calls = 0;
  const provider = {
    ...controlledInference().provider,
    async listModels() {
      calls++;
      if (calls !== 1) return [alternate];
      started.resolve();
      return previous.promise;
    },
  };
  await withAgent(async ({ scope, notifyConfigInvalidated }) => {
    const initial = scope.listModels(surface, ownerProof);
    await started.promise;
    notifyConfigInvalidated(model.provider);
    expect((await scope.listModels(surface, ownerProof)).map(({ id }) => id))
      .toEqual([alternate.id]);
    previous.resolve([catalogModel]);
    await initial;
    expect((await scope.listModels(surface, ownerProof)).map(({ id }) => id))
      .toEqual([alternate.id]);
    expect(calls).toBe(2);
  }, { [model.provider]: provider });
});
