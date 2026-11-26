// src/agent/trace.ts
import type { RunState } from "./run-state.ts";
import type { PolicyAuditEvent } from "../policy/approval.ts";
export type AgentRunStatus =
  "completed" | "max_model_calls" | "max_tool_calls" | "max_tool_result_chars" | "cancelled";

export type AgentTraceEvent =
  | {
      type: "tools_exposed";
      toolNames: readonly string[];
      source: "initial" | "search";
      toolCallId?: string;
    }
  | {
      type: "state_changed";
      state: Readonly<RunState>;
    }
  | {
      type: "run_started";
      maxModelCalls: number;
      maxToolCalls: number;
    }
  | {
      type: "model_requested";
      modelCall: number;
      messageCount: number;
    }
  | {
      type: "model_responded";
      modelCall: number;
      responseType: "final" | "tool_calls";
      requestedTools: number;
    }
  | {
      type: "tool_started";
      toolCallId: string;
      toolName: string;
    }
  | {
      type: "tool_finished";
      toolCallId: string;
      toolName: string;
      ok: boolean;
      outputChars: number;
      errorCode?: string;
      cached?: boolean;
    }
  | {
      type: "tool_result_omitted";
      toolCallId: string;
    }
  | {
      type: "run_finished";
      status: AgentRunStatus;
      modelCalls: number;
      toolCalls: number;
    }
  | {
      type: "run_failed";
      stage: "model" | "protocol" | "tool" | "context";
      errorType: string;
      errorCode?: import("../llm/errors.ts").LLMRequestErrorCode;
    }
  | {
      type: "context_built";
      keptTurns: number;
      droppedTurns: number;
      estimatedInputTokens: number;
    }
  | {
      type: "context_compacted";
      summaryCalls: number;
      compactedTurns: number;
      estimatedBefore: number;
      estimatedAfter: number;
    }
  | {
      type: "compaction_failed";
      errorType: string;
    }
  | PolicyAuditEvent;

export type TraceHandler = (event: AgentTraceEvent) => void;
