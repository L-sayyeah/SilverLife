import { estimateContextTokens } from "../agent/context.ts";
import type { LLMProvider } from "../llm/provider.ts";
import type { RunUsage } from "./types.ts";

type Role = "agent" | "reranker" | "embedding";
type Tokens = { input: number | null; output: number | null };
const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** 只在独立评测命令中使用，在线 Agent 不安装这些包装器。 */
export class UsageRecorder {
  readonly counts = { agent: 0, reranker: 0, embedding: 0 };
  private readonly tokens: Record<Role, Tokens[]> = { agent: [], reranker: [], embedding: [] };
  estimatedInputTokens = 0;
  discoveryLatencyMs = 0;
  totalLatencyMs = 0;

  provider(base: LLMProvider, role: "agent" | "reranker"): LLMProvider {
    return {
      generate: async (messages, tools, options) => {
        if (this.counts.agent + this.counts.reranker >= 24)
          throw new Error("Evaluation model call budget exhausted");
        this.counts[role]++;
        this.estimatedInputTokens += estimateContextTokens(messages, tools);
        return base.generate(messages, tools, options);
      },
    };
  }

  /** 可注入 Fake HTTP 做用量测试；缺失/无效 usage 明确保留未知。 */
  fetch(role: Role, transport: typeof fetch = fetch): typeof fetch {
    return async (input, init) => {
      const response = await transport(input, init);
      try {
        const body = await response.clone().json();
        const usage = body?.usage;
        this.tokens[role].push({
          input: number(
            usage?.prompt_tokens ??
              usage?.input_tokens ??
              (role === "embedding" ? usage?.total_tokens : undefined),
          ),
          output:
            role === "embedding" ? 0 : number(usage?.completion_tokens ?? usage?.output_tokens),
        });
      } catch {
        this.tokens[role].push({ input: null, output: null });
      }
      return response;
    };
  }

  snapshot(): RunUsage {
    const llm = [...this.tokens.agent, ...this.tokens.reranker];
    const llmCalls = this.counts.agent + this.counts.reranker;
    const sum = (records: Tokens[], count: number, key: keyof Tokens): number | null =>
      records.length === count && records.every((item) => item[key] !== null)
        ? records.reduce((total, item) => total + item[key]!, 0)
        : null;
    return {
      agentModelCalls: this.counts.agent,
      rerankerModelCalls: this.counts.reranker,
      embeddingCalls: this.counts.embedding,
      inputTokens: sum(llm, llmCalls, "input"),
      outputTokens: sum(llm, llmCalls, "output"),
      embeddingInputTokens: sum(this.tokens.embedding, this.counts.embedding, "input"),
      estimatedInputTokens: this.estimatedInputTokens,
      observedTokenCalls: llm.filter((item) => item.input !== null && item.output !== null).length,
      discoveryLatencyMs: this.discoveryLatencyMs,
      totalLatencyMs: this.totalLatencyMs,
    };
  }
}
