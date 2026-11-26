import type { ToolCall, AgentMessage } from "../agent/types.ts";
import type { ToolExecutor } from "../tools/executor.ts";
import type Type from "typebox";
import type { LLMProvider } from "../llm/provider.ts";
import type { WorkflowCheckpointStore } from "../memory/checkpoint.ts";
import type { WorkflowLLMService } from "./nodes/llm.ts";

export type WorkflowStatus = "running" | "waiting_for_input" | "completed" | "failed" | "cancelled";

export interface WorkflowUsage {
  readonly steps: number;
  readonly toolCalls: number;
  readonly toolResultChars: number;
  readonly modelCalls: number;
  readonly modelInputTokens: number;
  readonly modelOutputChars: number;
}

export interface WorkflowConversationMessage {
  readonly eventId: string;
  readonly role: "user" | "assistant";
  readonly source: "user" | "agent" | "workflow" | "session";
  readonly content: string;
  readonly workflowId?: string;
}

export interface WorkflowStartContext {
  readonly sessionId: string;
  readonly currentUserInput: string;
  readonly relevantConversation: readonly WorkflowConversationMessage[];
}

export interface WorkflowStepServices {
  readonly llm: WorkflowLLMService;
  readonly tools: { execute(call: ToolCall): Promise<Extract<AgentMessage, { role: "tool" }>> };
  readonly trace: { note(code: string): void };
}

export interface WorkflowError {
  readonly code: string;
  readonly message: string;
}

/**
 * 一个 Workflow 的运行快照。
 *
 * TState：业务过程中需要保存的数据
 * TOutput：完成后产生的业务结果
 */
export interface WorkflowSnapshot<TState, TOutput> {
  readonly workflowId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly parentRunId?: string;
  readonly version: 1;
  readonly revision: number;

  readonly status: WorkflowStatus;
  /** ready 可安全领取；executing 表示步骤可能已有副作用，禁止自动重放。 */
  readonly executionState?: "ready" | "executing";
  readonly stepId: string | null;
  readonly state: TState;
  readonly usage: WorkflowUsage;
  readonly startContext: WorkflowStartContext;

  readonly prompt?: string;
  readonly output?: TOutput;
  readonly error?: WorkflowError;
}

export interface WorkflowStepContext<TState> {
  readonly inputResultId?: string;
  readonly formSubmission?: import("../domains/task-form.ts").FormSubmission;
  readonly selection?: import("../domains/travel/types.ts").RouteSelection;
  readonly timeContext?: { referenceAt: string; timeZone: string };
  readonly runId: string;
  readonly revision: number;

  readonly state: Readonly<TState>;

  // 第一次执行时是初始输入；
  // 恢复时是用户补充的信息。
  // 仅传给本次 run/resume 的第一个步骤，后续步骤为 undefined。
  readonly input: string | undefined;

  readonly signal: AbortSignal | undefined;
  readonly startContext: Readonly<WorkflowStartContext>;
  readonly services: WorkflowStepServices;

  /** 记录 Workflow 独立预算与审计，再通过真实 ToolExecutor 执行业务工具。 */
  executeTool(
    executor: ToolExecutor,
    call: ToolCall,
  ): Promise<Extract<AgentMessage, { role: "tool" }>>;
}

export type WorkflowStepResult<TState, TOutput> =
  | {
      readonly kind: "next";
      readonly nextStep: string;
      readonly state: TState;
    }
  | {
      readonly kind: "wait";
      readonly resumeAt: string;
      readonly prompt: string;
      readonly state: TState;
    }
  | {
      readonly kind: "complete";
      readonly output: TOutput;
      readonly state: TState;
    }
  | {
      readonly kind: "fail";
      readonly error: WorkflowError;
      readonly state: TState;
    };

export interface WorkflowStep<TState, TOutput> {
  readonly id: string;

  run(
    context: WorkflowStepContext<TState>,
  ): WorkflowStepResult<TState, TOutput> | Promise<WorkflowStepResult<TState, TOutput>>;
}

export interface WorkflowDefinition<TState, TOutput> {
  readonly id: string;
  readonly initialStep: string;
  readonly stateSchema: Type.TSchema;
  readonly outputSchema: Type.TSchema;

  createInitialState(context?: { inputResultId?: string }): TState;

  readonly steps: readonly WorkflowStep<TState, TOutput>[];
}

export interface WorkflowRunnerOptions {
  /** 每次 run/resume 最多执行的步骤数，默认 32。 */
  maxStepsPerInvocation?: number;
  /** 独立于 AgentRuntime 的工具调用上限，默认 24。 */
  maxToolCallsPerInvocation?: number;
  /** 独立于 AgentRuntime 的累计工具结果字符上限，默认 256000。 */
  maxToolResultCharsPerInvocation?: number;
  /** 每次 run/resume 跨节点累计的模型次数上限，默认 8；不自动重试。 */
  maxModelCallsPerInvocation?: number;
  /** 每个节点单次模型请求的估算输入 Token 上限，默认 128000。 */
  maxModelInputTokens?: number;
  /** 每个节点单次模型回答的字符上限，默认 16000。 */
  maxModelOutputChars?: number;
  /** 每次模型请求的超时，默认 15000ms。 */
  modelTimeoutMs?: number;
  checkpointStore?: WorkflowCheckpointStore;
  services?: { provider?: LLMProvider; executor?: ToolExecutor };
}
