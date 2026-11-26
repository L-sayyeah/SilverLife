// src/agent/run-state.ts

export type RunPhase =
  "ready" | "calling_model" | "executing_tools" | "completed" | "stopped" | "failed";

export type StopReason =
  "max_model_calls" | "max_tool_calls" | "max_tool_result_chars" | "cancelled";

export type FailureStage = "model" | "protocol" | "tool" | "context";

export interface RunState {
  phase: RunPhase;
  modelCalls: number;
  toolCalls: number;
  pendingToolCalls: number;
  stopReason?: StopReason;
  failureStage?: FailureStage;
}

export class AgentRunStateMachine {
  private state: RunState = {
    phase: "ready",
    modelCalls: 0,
    toolCalls: 0,
    pendingToolCalls: 0,
  };

  constructor(private readonly onChange?: (state: Readonly<RunState>) => void) {}

  get snapshot(): Readonly<RunState> {
    return { ...this.state };
  }

  private requirePhase(...allowed: RunPhase[]): void {
    if (!allowed.includes(this.state.phase)) {
      throw new Error(`Invalid state transition from ${this.state.phase}`);
    }
  }

  private update(next: RunState): void {
    this.state = next;

    // 观测回调失败不能破坏已提交的状态转换
    try {
      this.onChange?.(this.snapshot);
    } catch {
      // Best-effort observer
    }
  }

  // 开始一次模型调用
  startModelCall(): void {
    this.requirePhase("ready");

    this.update({
      ...this.state,
      phase: "calling_model",
      modelCalls: this.state.modelCalls + 1,
    });
  }

  // 模型返回工具调用请求
  startToolBatch(count: number): void {
    this.requirePhase("calling_model");

    if (!Number.isInteger(count) || count <= 0) {
      throw new Error("Invalid tool batch size");
    }

    this.update({
      ...this.state,
      phase: "executing_tools",
      pendingToolCalls: count,
    });
  }

  // 单个工具调用已经产生结果
  finishToolCall(): void {
    this.requirePhase("executing_tools");

    const remaining = this.state.pendingToolCalls - 1;

    if (remaining < 0) {
      throw new Error("Unexpected tool result");
    }

    this.update({
      ...this.state,
      toolCalls: this.state.toolCalls + 1,
      pendingToolCalls: remaining,
      phase: remaining === 0 ? "ready" : "executing_tools",
    });
  }

  // 模型返回最终回答
  complete(): void {
    this.requirePhase("calling_model");

    this.update({
      ...this.state,
      phase: "completed",
    });
  }

  // 执行预算耗尽
  stop(reason: StopReason): void {
    this.requirePhase("ready", "calling_model", "executing_tools");

    // 预算耗尽应在工具批次开始前处理。
    // 只有主动取消才允许中断正在执行的工具批次。
    if (this.state.phase === "executing_tools" && reason !== "cancelled") {
      throw new Error("Only cancellation can stop an active tool batch");
    }

    this.update({
      ...this.state,
      phase: "stopped",
      stopReason: reason,
      pendingToolCalls: 0,
    });
  }

  // 不可恢复的运行异常
  fail(stage: FailureStage): void {
    this.requirePhase("ready", "calling_model", "executing_tools");

    this.update({
      ...this.state,
      phase: "failed",
      failureStage: stage,
    });
  }
}
