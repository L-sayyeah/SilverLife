import { OpenAICompatibleProvider } from "../llm/openai-compatible.ts";

/** Only the routing provider uses these options; the main Agent's model settings remain independent. */
export function createRoutingProvider(
  options: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {},
) {
  const env = options.env ?? process.env,
    baseUrl = env.LLM_BASE_URL ?? "https://api.openai.com/v1",
    model = env.INTENT_ROUTING_MODEL?.trim() || env.LLM_MODEL || "";
  const thinking = env.INTENT_ROUTING_THINKING ?? "auto";
  if (!["auto", "off", "inherit"].includes(thinking))
    throw new Error("INVALID_ROUTING_THINKING_MODE");
  // Alibaba's documented enable_thinking extension for hybrid Qwen/DeepSeek families.
  // Reasoning-only variants and other hosts inherit their own protocol by default.
  const knownHybrid =
    /aliyuncs\.com$/i.test(new URL(baseUrl).hostname) &&
    /^(?:deepseek-v4|qwen3\.[5-8])/i.test(model) &&
    !/thinking|r1/i.test(model);
  return new OpenAICompatibleProvider({
    apiKey: env.LLM_API_KEY ?? "",
    baseUrl,
    model,
    ...(thinking === "off" || (thinking === "auto" && knownHybrid)
      ? { enableThinking: false }
      : {}),
    ...(knownHybrid ? { temperature: 0 } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}
