// Shared Pi Model -> SDK ModelInfo conversion (used by both plugin-loader and peers without circular imports).
import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type { ModelInfo } from "../sdk/plugin.ts";

/** Converts a Pi `Model` into the public SDK `ModelInfo` catalog shape. */
export function toModelInfo(model: Model<Api>): ModelInfo {
  return {
    provider: model.provider,
    id: model.id,
    ref: `${model.provider}/${model.id}`,
    name: model.name ?? model.id,
    reasoning: Boolean(model.reasoning),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    ...(model.input ? { input: [...model.input] } : {}),
    thinkingLevels: getSupportedThinkingLevels(model),
  };
}
