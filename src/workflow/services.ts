import type { AgentMessage, ToolCall } from "../agent/types.ts";
import { DEFAULT_CONTENT_LIMITS, DEFAULT_EXECUTION_LIMITS } from "../config/limits.ts";
import { RunCancelledError } from "../agent/abort.ts";
import { MIN_TOOL_RESULT_CHARS, type ToolExecutor } from "../tools/executor.ts";
import type { WorkflowRunnerOptions, WorkflowStepServices, WorkflowUsage } from "./types.ts";
import type { WorkflowTraceEvent } from "./trace.ts";
import { createWorkflowLLMService } from "./nodes/llm.ts";
import { WorkflowExecutionError } from "./errors.ts";
import type { ToolWriteGuard } from "../tools/write-guard.ts";

export type MutableWorkflowUsage = { -readonly [K in keyof WorkflowUsage]: number };
export const emptyWorkflowUsage = (): MutableWorkflowUsage => ({
  steps: 0,
  toolCalls: 0,
  toolResultChars: 0,
  modelCalls: 0,
  modelInputTokens: 0,
  modelOutputChars: 0,
});

export function createStepServices(
  options: WorkflowRunnerOptions,
  scope: {
    memoryContext?: import("../agent/memory-context.ts").RunMemoryContext;
    signal?: AbortSignal;
    writeGuard?: ToolWriteGuard;
    isActive(): boolean;
    usage: MutableWorkflowUsage;
    identity: Pick<
      WorkflowTraceEvent,
      "sessionId" | "taskId" | "workflowId" | "runId" | "revision" | "stepId" | "parentRunId"
    >;
    emit(event: WorkflowTraceEvent): void;
  },
): {
  services: WorkflowStepServices;
  executeTool(
    executor: ToolExecutor,
    call: ToolCall,
  ): Promise<Extract<AgentMessage, { role: "tool" }>>;
} {
  let toolBusy = false;
  let modelBusy = false;
  const { usage, signal, identity, emit } = scope;
  const assertActive = () => {
    if (!scope.isActive() || signal?.aborted) throw new RunCancelledError();
  };
  const llm = createWorkflowLLMService(options.services?.provider, {
    memoryContext: scope.memoryContext,
    signal,
    isActive: scope.isActive,
    timeoutMs: options.modelTimeoutMs ?? 15_000,
    maxInputTokens: options.maxModelInputTokens ?? DEFAULT_CONTENT_LIMITS.workflowModelInputTokens,
    maxOutputChars: options.maxModelOutputChars ?? DEFAULT_CONTENT_LIMITS.workflowModelOutputChars,
    beforeCall(inputTokens) {
      if (
        usage.modelCalls >=
        (options.maxModelCallsPerInvocation ?? DEFAULT_EXECUTION_LIMITS.workflowModelCalls)
      )
        throw new WorkflowExecutionError(
          "WORKFLOW_LLM_CALL_LIMIT",
          "Workflow LLM call limit exceeded",
        );
      usage.modelCalls++;
      usage.modelInputTokens += inputTokens;
      emit({ ...identity, type: "workflow_llm_started", modelCall: usage.modelCalls, inputTokens });
    },
    afterCall(outputChars) {
      usage.modelOutputChars += outputChars;
      emit({
        ...identity,
        type: "workflow_llm_finished",
        modelCall: usage.modelCalls,
        outputChars,
      });
    },
  });
  const executeTool = async (executor: ToolExecutor, call: ToolCall) => {
    assertActive();
    if (toolBusy)
      throw new WorkflowExecutionError(
        "WORKFLOW_TOOL_CONCURRENCY",
        "Workflow tools must execute sequentially",
      );
    if (
      usage.toolCalls >=
      (options.maxToolCallsPerInvocation ?? DEFAULT_EXECUTION_LIMITS.workflowToolCalls)
    )
      throw new WorkflowExecutionError("WORKFLOW_TOOL_LIMIT", "Workflow tool call limit exceeded");
    const remaining =
      (options.maxToolResultCharsPerInvocation ?? DEFAULT_CONTENT_LIMITS.runToolResultChars) -
      usage.toolResultChars;
    if (remaining < MIN_TOOL_RESULT_CHARS)
      throw new WorkflowExecutionError(
        "WORKFLOW_TOOL_RESULT_LIMIT",
        "Workflow tool result budget exhausted",
      );
    toolBusy = true;
    usage.toolCalls++;
    const toolIdentity = { ...identity, toolCallId: call.id, toolName: call.name };
    emit({ ...toolIdentity, type: "workflow_tool_started" });
    try {
      const message = await executor.execute(
        call,
        {
          signal,
          writeGuard: scope.writeGuard,
          onPolicyEvent: (event) => emit({ ...identity, type: "workflow_policy", event }),
        },
        { maxOutputChars: remaining },
      );
      usage.toolResultChars += message.content.length;
      const payload = JSON.parse(message.content);
      const errorCode =
        typeof payload.error?.code === "string" && /^[A-Z0-9_]{1,64}$/.test(payload.error.code)
          ? payload.error.code
          : undefined;
      emit({
        ...toolIdentity,
        type: "workflow_tool_finished",
        ok: payload.ok === true,
        outputChars: message.content.length,
        ...(errorCode ? { errorCode } : {}),
      });
      return message;
    } catch (error) {
      emit({
        ...toolIdentity,
        type: "workflow_tool_finished",
        ok: false,
        outputChars: 0,
        errorCode: signal?.aborted ? "CANCELLED" : "EXECUTION_FAILED",
      });
      throw error;
    } finally {
      toolBusy = false;
    }
  };
  return {
    executeTool,
    services: {
      llm: {
        async generate(request) {
          assertActive();
          if (modelBusy)
            throw new WorkflowExecutionError(
              "WORKFLOW_LLM_CONCURRENCY",
              "Workflow LLM calls must execute sequentially",
            );
          modelBusy = true;
          try {
            return await llm.generate(request);
          } catch (error) {
            emit({
              ...identity,
              type: "workflow_llm_failed",
              errorCode: signal?.aborted
                ? "CANCELLED"
                : error instanceof WorkflowExecutionError
                  ? error.code
                  : "WORKFLOW_LLM_FAILED",
            });
            throw error;
          } finally {
            modelBusy = false;
          }
        },
      },
      tools: {
        async execute(call) {
          if (!options.services?.executor)
            throw new WorkflowExecutionError(
              "WORKFLOW_TOOL_UNAVAILABLE",
              "Workflow Tool service is not configured",
            );
          return executeTool(options.services.executor, call);
        },
      },
      trace: {
        note(code) {
          if (!/^[A-Z0-9_]{1,64}$/.test(code)) throw new Error("Trace notes must be fixed codes");
          emit({ ...identity, type: "workflow_note", code });
        },
      },
    },
  };
}
