// src/llm/provider.ts

import type { ToolSpec } from "../tools/registry.ts";
export type { ToolSpec } from "../tools/registry.ts";
import type { AgentMessage, ModelResponse } from "../agent/types.js";

export interface ModelCallOptions {
  resolveImage?: import("../agent/images.ts").ImageResolver;
  signal?: AbortSignal;
  /** Optional completion budget, used by small structured routing requests. */
  maxOutputTokens?: number;
}

export interface LLMProvider {
  generate(
    messages: AgentMessage[],
    tools: ToolSpec[],
    options?: ModelCallOptions,
  ): Promise<ModelResponse>;
}
