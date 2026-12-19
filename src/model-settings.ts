import { validateSettingValue, type ModelInfo, type SettingInput, type SettingValue } from "@windline/sdk";

export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export function modelKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

export function customModelInput(providers?: string[], value?: ModelInfo[]): SettingInput {
  return {
    kind: "input", id: "customModels", label: "Custom models", mode: "configured",
    description: "Add model IDs supported by an installed provider. These entries supplement the startup catalog.",
    type: "list", maxItems: 64, default: [],
    ...(value ? { value: value as unknown as SettingValue } : {}),
    ...(providers?.length === 0 ? { disabled: true, disabledReason: "No runnable inference providers are available." } : {}),
    items: {
      type: "object", fields: [
        { id: "provider", label: "Provider", required: true, ...(providers
          ? { type: "select" as const, options: providers.map(provider => ({ value: provider, label: provider })) }
          : { type: "text" as const }) },
        { id: "id", label: "Model ID", required: true, type: "text", maxLength: 256 },
        { id: "label", label: "Display name", required: true, type: "text", maxLength: 256 },
        { id: "contextWindow", label: "Context window", type: "number", min: 1, max: Number.MAX_SAFE_INTEGER, step: 1 },
        { id: "maxOutputTokens", label: "Maximum output tokens", type: "number", min: 1, max: Number.MAX_SAFE_INTEGER, step: 1 },
        { id: "supportsTools", label: "Tools", required: true, type: "boolean" },
        { id: "supportsImages", label: "Images", type: "boolean" },
        { id: "supportsFast", label: "Fast mode", type: "boolean" },
        { id: "supportsStreaming", label: "Streaming", type: "boolean" },
        { id: "supportsStructuredOutput", label: "Structured output", type: "boolean" },
        { id: "efforts", label: "Reasoning efforts", type: "multiselect",
          options: REASONING_EFFORTS.map(value => ({ value, label: value })) },
      ],
    },
  };
}

export function validCustomModels(value: unknown): value is ModelInfo[] {
  if (!Array.isArray(value) || validateSettingValue(customModelInput(), value)) return false;
  const keys = new Set<string>();
  for (const model of value) {
    const key = modelKey(model.provider, model.id);
    if (keys.has(key) || !model.provider.trim() || !model.id.trim() || !model.label.trim()) return false;
    keys.add(key);
  }
  return true;
}
