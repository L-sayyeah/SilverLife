import type { AgentMessage } from "./types.js";
import type { ToolSpec } from "../llm/provider.js";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";

import { estimateContextTokens, groupTurns, validateTurn } from "./context.js";

import { conversationSummaryMessage, type ContextState } from "./context-state.js";
import { buildSummaryMessages } from "../llm/summarizer.ts";
import { assertAgentMessages } from "./messages.ts";

export interface SummaryRequest {
  previousSummary: string | null;
  turns: AgentMessage[][];
  signal?: AbortSignal;
}

export interface CompactionSummarizer {
  summarize(request: SummaryRequest): Promise<string>;
}

export interface CompactionOptions {
  maxEstimatedInputTokens: number;
  triggerRatio?: number;
  keepRecentTurns?: number;
  maxSummaryRequestTokens?: number;
  maxSummaryCalls?: number;
  maxSummaryChars?: number;
}

export interface CompactionResult {
  state: ContextState;
  summaryCalls: number;
  estimatedBefore: number;
  estimatedAfter: number;
}

export class ContextCompactor {
  private readonly triggerRatio: number;
  private readonly keepRecentTurns: number;
  private readonly maxSummaryRequestTokens: number;
  private readonly maxSummaryCalls: number;
  private readonly maxSummaryChars: number;

  constructor(
    private readonly summarizer: CompactionSummarizer,
    private readonly options: CompactionOptions,
  ) {
    this.triggerRatio = options.triggerRatio ?? 0.8;
    this.keepRecentTurns = options.keepRecentTurns ?? 3;
    this.maxSummaryRequestTokens =
      options.maxSummaryRequestTokens ?? DEFAULT_CONTENT_LIMITS.summaryRequestTokens;
    this.maxSummaryCalls = options.maxSummaryCalls ?? 2;
    this.maxSummaryChars = options.maxSummaryChars ?? DEFAULT_CONTENT_LIMITS.summaryChars;

    if (
      !Number.isInteger(options.maxEstimatedInputTokens) ||
      options.maxEstimatedInputTokens <= 0 ||
      this.triggerRatio <= 0 ||
      this.triggerRatio > 1 ||
      !Number.isInteger(this.keepRecentTurns) ||
      this.keepRecentTurns < 1 ||
      !Number.isInteger(this.maxSummaryRequestTokens) ||
      this.maxSummaryRequestTokens < 1 ||
      !Number.isInteger(this.maxSummaryCalls) ||
      this.maxSummaryCalls < 1 ||
      !Number.isInteger(this.maxSummaryChars) ||
      this.maxSummaryChars < 1
    ) {
      throw new Error("Invalid compaction configuration");
    }
  }

  private estimateActive(
    system: Extract<AgentMessage, { role: "system" | "user" }>,
    turns: AgentMessage[][],
    state: ContextState,
    tools: ToolSpec[],
  ): number {
    const activeTurns = turns.slice(state.compactedTurnCount);

    const summaryMessage = conversationSummaryMessage(state.summary);

    return estimateContextTokens(
      [system, ...(summaryMessage ? [summaryMessage] : []), ...activeTurns.flat()],
      tools,
    );
  }

  async compactIfNeeded(
    fullHistory: AgentMessage[],
    tools: ToolSpec[],
    initialState: ContextState,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    assertAgentMessages(fullHistory);
    const [system, ...body] = fullHistory;

    if (!system || system.role !== "system" || body.some((m) => m.role === "system")) {
      throw new Error("Invalid conversation history");
    }

    const turns = groupTurns(body);

    if (turns.length === 0) {
      throw new Error("Conversation has no user turn");
    }

    // 压缩之前先检查工具调用协议
    for (const turn of turns) {
      validateTurn(turn);
    }

    if (
      !Number.isSafeInteger(initialState.compactedTurnCount) ||
      initialState.compactedTurnCount < 0 ||
      initialState.compactedTurnCount >= turns.length ||
      !(initialState.summary === null || typeof initialState.summary === "string") ||
      (initialState.compactedTurnCount > 0 && !initialState.summary?.trim())
    ) {
      throw new Error("Invalid compaction state");
    }

    let state: ContextState = {
      ...initialState,
    };

    const estimatedBefore = this.estimateActive(system, turns, state, tools);

    let summaryCalls = 0;

    while (summaryCalls < this.maxSummaryCalls) {
      if (signal?.aborted) {
        throw new Error("Compaction cancelled");
      }

      const activeTokens = this.estimateActive(system, turns, state, tools);

      const threshold = this.options.maxEstimatedInputTokens * this.triggerRatio;

      if (activeTokens < threshold) {
        break;
      }

      // 最新 keepRecentTurns 个轮次不能参与压缩
      const eligibleEnd = turns.length - this.keepRecentTurns;

      if (eligibleEnd <= state.compactedTurnCount) {
        break;
      }

      // 按完整轮次打包，防止摘要请求自身过长
      const batch: AgentMessage[][] = [];

      for (let i = state.compactedTurnCount; i < eligibleEnd; i++) {
        batch.push(turns[i]!);

        const summaryInput = buildSummaryMessages({ previousSummary: state.summary, turns: batch });

        if (estimateContextTokens(summaryInput, []) > this.maxSummaryRequestTokens) {
          batch.pop();
          break;
        }
      }

      // 连一个完整旧轮次也装不下：
      // 留给 ContextBuilder 做保守裁剪
      if (batch.length === 0) {
        break;
      }

      const summary = (
        await this.summarizer.summarize({
          previousSummary: state.summary,
          turns: structuredClone(batch),
          signal,
        })
      ).trim();

      if (!summary || summary.length > this.maxSummaryChars) {
        throw new Error("Summarizer returned an invalid summary");
      }

      // 只有成功产生摘要后，才推进已压缩轮次
      state = {
        summary,
        compactedTurnCount: state.compactedTurnCount + batch.length,
      };

      summaryCalls++;
    }

    return {
      state,
      summaryCalls,
      estimatedBefore,
      estimatedAfter: this.estimateActive(system, turns, state, tools),
    };
  }
}
