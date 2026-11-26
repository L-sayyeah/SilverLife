import { describe, expect, it } from "vitest";

import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";

import type { LLMProvider } from "../src/llm/provider.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";

import { ToolRegistry } from "../src/tools/registry.ts";

import { ContextCompactor, type CompactionSummarizer } from "../src/agent/compaction.ts";

import { createContextState } from "../src/agent/context-state.ts";
import { CONTEXT_TRUST_RULE } from "../src/config/trust.ts";
import { estimateContextTokens } from "../src/agent/context.ts";
import { buildSummaryMessages } from "../src/llm/summarizer.ts";

describe("AgentRuntime Context Integration", () => {
  it("compacts history before calling the LLM", async () => {
    let summaryCalls = 0;
    // 保留原来的小历史预算，同时计入新增的固定系统提示开销。
    const maxInputTokens =
      350 + estimateContextTokens([{ role: "system", content: CONTEXT_TRUST_RULE }], []);

    // 模拟摘要模型
    const summarizer: CompactionSummarizer = {
      async summarize({ turns }) {
        summaryCalls++;

        return `已总结 ${turns.length} 个历史轮次。`;
      },
    };

    const compactor = new ContextCompactor(summarizer, {
      maxEstimatedInputTokens: maxInputTokens,
      triggerRatio: 0.8,
      keepRecentTurns: 1,
      // Keep the fixture's history capacity independent of summarizer-policy wording.
      maxSummaryRequestTokens:
        5000 +
        estimateContextTokens(buildSummaryMessages({ previousSummary: null, turns: [] }), []),
      maxSummaryCalls: 1,
      maxSummaryChars: 200,
    });

    let observedMessages: AgentMessage[] = [];

    // 模拟正常对话模型
    const provider: LLMProvider = {
      async generate(messages: AgentMessage[]): Promise<ModelResponse> {
        observedMessages = structuredClone(messages);

        return {
          type: "final",
          content: "可以考虑做一道清淡的家常菜。",
        };
      },
    };

    const history: AgentMessage[] = [
      {
        role: "user",
        content: "以前的长问题A".repeat(80),
      },
      {
        role: "assistant",
        content: "以前的长回复A".repeat(80),
      },
      {
        role: "user",
        content: "以前的长问题B".repeat(80),
      },
      {
        role: "assistant",
        content: "以前的长回复B".repeat(80),
      },
    ];

    const agent = new AgentRuntime(provider, new ToolRegistry(), {
      systemPrompt: "你是 SilverLife。",
      maxEstimatedInputTokens: maxInputTokens,
      compactor,
    });

    const result = await agent.run("推荐一道晚餐", history, {
      contextState: createContextState(),
    });

    expect(result.status).toBe("completed");

    // 摘要模型被调用一次
    expect(summaryCalls).toBe(1);

    // 前两个轮次已经被摘要覆盖
    expect(result.contextState.compactedTurnCount).toBe(2);

    // 实际模型输入不包含早期原始长对话
    const modelInput = JSON.stringify(observedMessages);

    expect(modelInput).not.toContain("以前的长问题A");

    expect(modelInput).not.toContain("以前的长问题B");

    expect(modelInput).toContain("已总结 2 个历史轮次");

    expect(modelInput).toContain("推荐一道晚餐");

    expect(observedMessages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining(CONTEXT_TRUST_RULE),
    });
    expect(observedMessages[0]).not.toMatchObject({
      content: expect.stringContaining("已总结 2 个历史轮次"),
    });
    expect(observedMessages[1]).toMatchObject({
      role: "assistant",
      content: expect.stringContaining("已总结 2 个历史轮次"),
    });

    // 完整历史仍保留
    expect(result.messages).toHaveLength(7);
    expect(history).toHaveLength(4);
    expect(estimateContextTokens(observedMessages, [])).toBeLessThanOrEqual(maxInputTokens);
  });
});
