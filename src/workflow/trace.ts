import type { PolicyAuditEvent } from "../policy/approval.ts";
import type { WorkflowStartContext } from "./types.ts";
import type { ToolWriteGuard } from "../tools/write-guard.ts";

interface WorkflowTraceContext {
  readonly sessionId?: string;
  readonly taskId: string;
  readonly parentRunId?: string;
  readonly workflowId: string;
  readonly runId: string;
  readonly revision: number;
  readonly stepId: string | null;
}

/** 只记录标识、状态和计数，不记录用户输入、参数、正文或审批内容。 */
export type WorkflowTraceEvent = WorkflowTraceContext &
  (
    | { type: "workflow_step_started" }
    | { type: "workflow_step_finished"; outcome: "next" | "wait" | "complete" | "fail" }
    | { type: "workflow_tool_started"; toolCallId: string; toolName: string }
    | {
        type: "workflow_tool_finished";
        toolCallId: string;
        toolName: string;
        ok: boolean;
        outputChars: number;
        errorCode?: string;
      }
    | { type: "workflow_policy"; event: PolicyAuditEvent }
    | { type: "workflow_llm_started"; modelCall: number; inputTokens: number }
    | { type: "workflow_llm_finished"; modelCall: number; outputChars: number }
    | { type: "workflow_llm_failed"; errorCode: string }
    | { type: "workflow_note"; code: string }
    | { type: "workflow_checkpoint_saved"; status: string }
    | {
        type: "workflow_invocation_finished";
        status: "waiting_for_input" | "completed" | "failed" | "cancelled";
        steps: number;
        toolCalls: number;
        toolResultChars: number;
        modelCalls: number;
        modelInputTokens: number;
        modelOutputChars: number;
      }
  );

export type WorkflowTraceHandler = (event: WorkflowTraceEvent) => void;

export interface WorkflowExecutionOptions {
  inputResultId?: string;
  formSubmission?: import("../domains/task-form.ts").FormSubmission;
  selection?: import("../domains/travel/types.ts").RouteSelection;
  timeContext?: { referenceAt: string; timeZone: string };
  writeGuard?: ToolWriteGuard;
  signal?: AbortSignal;
  sessionId?: string;
  taskId?: string;
  parentRunId?: string;
  startContext?: WorkflowStartContext;
  /** Per-invocation reference only; never persisted in a Workflow checkpoint. */
  memoryContext?: import("../agent/memory-context.ts").RunMemoryContext;
  onEvent?: WorkflowTraceHandler;
}
