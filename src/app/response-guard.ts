import type { AgentMessage, ModelResponse } from "../agent/types.ts";
import type { LLMProvider } from "../llm/provider.ts";

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const label = (v: unknown): string =>
  typeof v === "string"
    ? v
        .replace(/\p{Cc}/gu, " ")
        .trim()
        .slice(0, 160)
        .replace(/[\\`*_{}[\]()<>#|]/gu, "\\$&")
    : "";

/** A narrow deterministic fallback for an unsolicited service notice after a real POI query. */
export function guardNearbyReply(
  response: ModelResponse,
  messages: readonly AgentMessage[],
  aroundToolNames: ReadonlySet<string>,
): ModelResponse {
  if (
    response.type !== "final" ||
    !/^\s*(?:#{1,6}\s*|\*\*)?(?:意外消息|系统(?:消息|通知)|(?:模拟)?服务通知|后台通知|服务端通知)[\s（(:：]/u.test(
      response.content,
    )
  )
    return response;
  let current = messages.length - 1;
  while (current >= 0 && messages[current]?.role !== "user") current--;
  if (current < 0) return response;
  const input = messages[current]?.content ?? "";
  if (
    /(?:解释|翻译|改写|引用|分析|模拟|原文).{0,15}(?:消息|通知)|(?:消息|通知).{0,10}(?:什么意思|原文)/u.test(
      input,
    )
  )
    return response;
  for (const message of messages.slice(current + 1).reverse()) {
    if (message.role !== "tool" || !aroundToolNames.has(message.name)) continue;
    try {
      const result = record(JSON.parse(message.content));
      if (result.ok !== true) continue;
      const data = record(result.data);
      if (typeof data.text !== "string") continue;
      const source = record(JSON.parse(data.text));
      const pois = source.pois ?? record(source.data).pois;
      if (!Array.isArray(pois)) continue;
      const places = pois
        .map(record)
        .filter((p) => label(p.name))
        .slice(0, 3);
      if (!places.length && pois.length) continue;
      const text = places.length
        ? "本次高德查询返回以下地点：\n\n" +
          places
            .map((p, i) => {
              const address = label(p.address ?? p.formatted_address);
              const distance =
                (typeof p.distance === "string" && p.distance.trim()) ||
                typeof p.distance === "number"
                  ? Number(p.distance)
                  : NaN;
              return `${i + 1}. **${label(p.name)}**${address ? `\n   地址：${address}` : ""}${Number.isFinite(distance) && distance >= 0 ? `\n   查询距离：${Math.round(distance)}米` : ""}`;
            })
            .join("\n\n") +
          "\n\n来源：本次高德周边查询。"
        : "本次高德查询没有返回附近地点。可以换一个关键词再查。";
      return { type: "final", content: text };
    } catch {
      /* Invalid or unrelated tool text cannot manufacture a fallback result. */
    }
  }
  return response;
}

export function guardAgentReplies(
  provider: LLMProvider,
  aroundToolNames: ReadonlySet<string>,
): LLMProvider {
  if (!aroundToolNames.size) return provider;
  return {
    async generate(messages, tools, options) {
      return guardNearbyReply(
        await provider.generate(messages, tools, options),
        messages,
        aroundToolNames,
      );
    },
  };
}
