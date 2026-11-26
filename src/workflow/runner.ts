import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Compile } from "typebox/compile";
import { DEFAULT_CONTENT_LIMITS, DEFAULT_EXECUTION_LIMITS } from "../config/limits.ts";
import { raceWithAbort, RunCancelledError } from "../agent/abort.ts";
import { MIN_TOOL_RESULT_CHARS } from "../tools/executor.ts";
import {
  InMemoryWorkflowCheckpointStore,
  validateCheckpoint,
  type WorkflowCheckpointStore,
} from "../memory/checkpoint.ts";
import { jsonClone } from "../memory/json.ts";
import type { WorkflowExecutionOptions, WorkflowTraceEvent } from "./trace.ts";
import type {
  WorkflowDefinition,
  WorkflowRunnerOptions,
  WorkflowSnapshot,
  WorkflowStepResult,
  WorkflowStep,
} from "./types.ts";
import {
  WorkflowCheckpointConflictError,
  WorkflowCheckpointCommitError,
  WorkflowExecutionError,
} from "./errors.ts";
import { createStepServices, emptyWorkflowUsage } from "./services.ts";

export type WorkflowRunOptions = WorkflowExecutionOptions;

export class WorkflowRunner<TState, TOutput> {
  readonly checkpointStore: WorkflowCheckpointStore;
  private readonly steps: Map<string, WorkflowStep<TState, TOutput>>;
  private readonly stateValidator;
  private readonly outputValidator;

  constructor(
    private readonly definition: WorkflowDefinition<TState, TOutput>,
    private readonly options: WorkflowRunnerOptions = {},
  ) {
    this.checkpointStore = options.checkpointStore ?? new InMemoryWorkflowCheckpointStore();
    this.steps = new Map(definition.steps.map((step) => [step.id, step]));
    this.stateValidator = Compile(definition.stateSchema);
    this.outputValidator = Compile(definition.outputSchema);
    if (
      !definition.id.trim() ||
      this.steps.size !== definition.steps.length ||
      definition.steps.some((step) => !step.id.trim())
    )
      throw new Error("Invalid or duplicate workflow step");
    if (!this.steps.has(definition.initialStep))
      throw new Error(`Unknown initial workflow step: ${definition.initialStep}`);
    const positive = [
      options.maxStepsPerInvocation ?? DEFAULT_EXECUTION_LIMITS.workflowSteps,
      options.modelTimeoutMs ?? 15_000,
      options.maxModelInputTokens ?? DEFAULT_CONTENT_LIMITS.workflowModelInputTokens,
      options.maxModelOutputChars ?? DEFAULT_CONTENT_LIMITS.workflowModelOutputChars,
    ];
    const nonnegative = [
      options.maxToolCallsPerInvocation ?? DEFAULT_EXECUTION_LIMITS.workflowToolCalls,
      options.maxModelCallsPerInvocation ?? DEFAULT_EXECUTION_LIMITS.workflowModelCalls,
    ];
    if (
      !positive.every((value) => Number.isSafeInteger(value) && value > 0) ||
      !nonnegative.every((value) => Number.isSafeInteger(value) && value >= 0)
    )
      throw new Error("Invalid Workflow budget");
    if (
      !Number.isSafeInteger(
        options.maxToolResultCharsPerInvocation ?? DEFAULT_CONTENT_LIMITS.runToolResultChars,
      ) ||
      (options.maxToolResultCharsPerInvocation ?? DEFAULT_CONTENT_LIMITS.runToolResultChars) <
        MIN_TOOL_RESULT_CHARS
    )
      throw new Error("Invalid Workflow tool result budget");
  }

  async run(
    input: string,
    options: WorkflowRunOptions = {},
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    const sessionId = options.sessionId ?? randomUUID();
    const snapshot = this.validate(
      {
        workflowId: this.definition.id,
        sessionId,
        taskId: options.taskId ?? randomUUID(),
        ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
        runId: randomUUID(),
        version: 1,
        revision: 0,
        status: "running",
        executionState: "ready",
        stepId: this.definition.initialStep,
        state: this.definition.createInitialState(
          options.inputResultId ? { inputResultId: options.inputResultId } : undefined,
        ),
        usage: emptyWorkflowUsage(),
        startContext: options.startContext ?? {
          sessionId,
          currentUserInput: input,
          relevantConversation: [],
        },
      },
      sessionId,
    );
    try {
      await this.checkpointStore.create(jsonClone(snapshot));
    } catch {
      await this.confirmCommit(snapshot);
    }
    return this.advance(snapshot, input, options);
  }

  async resume(
    snapshot: WorkflowSnapshot<TState, TOutput>,
    input: string,
    options: WorkflowRunOptions = {},
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    if (snapshot.status !== "waiting_for_input")
      throw new Error("Workflow is not waiting for input");
    this.validate(snapshot, options.sessionId);
    // 仅使用调用方提供的身份和修订号，业务状态以 Store 中的最新版本为准。
    return this.resumeById(snapshot.runId, snapshot.revision, input, {
      ...options,
      sessionId: options.sessionId ?? snapshot.sessionId,
    });
  }

  async resumeById(
    runId: string,
    expectedRevision: number,
    input: string,
    options: WorkflowRunOptions = {},
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    const stored = await this.checkpointStore.load(runId);
    if (!stored) throw new Error("Workflow Checkpoint not found");
    const current = this.validate(stored, options.sessionId);
    if (current.revision !== expectedRevision) throw new WorkflowCheckpointConflictError();
    if (current.status !== "waiting_for_input")
      throw new Error("Workflow is not waiting for input");
    return this.advance(current, input, options);
  }

  /** 返回已提交结果，或恢复 ready 边界；executing 需要业务核查。 */
  async recoverById(
    runId: string,
    expectedRevision: number,
    options: WorkflowRunOptions = {},
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    const stored = await this.checkpointStore.load(runId);
    if (!stored) throw new Error("Workflow Checkpoint not found");
    const current = this.validate(stored, options.sessionId);
    if (current.revision !== expectedRevision) throw new WorkflowCheckpointConflictError();
    if (current.status !== "running") return current;
    if (current.executionState !== "ready")
      throw new WorkflowExecutionError(
        "WORKFLOW_RECOVERY_UNSAFE",
        "Workflow step outcome requires verification before recovery",
      );
    return this.advance(
      current,
      current.usage.steps === 0 ? current.startContext.currentUserInput : undefined,
      options,
    );
  }

  async cancel(
    runId: string,
    expectedRevision: number,
    options: WorkflowRunOptions = {},
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    const stored = await this.checkpointStore.load(runId);
    if (!stored) throw new Error("Workflow Checkpoint not found");
    const current = this.validate(stored, options.sessionId);
    if (current.revision !== expectedRevision) throw new WorkflowCheckpointConflictError();
    if (
      current.status !== "waiting_for_input" &&
      !(current.status === "running" && current.executionState === "ready")
    )
      throw new Error("Workflow cannot be safely cancelled at this boundary");
    const { prompt: _prompt, executionState: _executionState, ...base } = current;
    void _prompt;
    void _executionState;
    return this.save(current, { ...base, status: "cancelled", stepId: null });
  }

  private validate(value: unknown, sessionId?: string): WorkflowSnapshot<TState, TOutput> {
    const snapshot = validateCheckpoint(value);
    if (snapshot.workflowId !== this.definition.id)
      throw new Error("Workflow snapshot does not match this definition");
    if (sessionId !== undefined && snapshot.sessionId !== sessionId)
      throw new Error("Workflow Checkpoint belongs to another session");
    if (
      !this.stateValidator.Check(snapshot.state) ||
      (snapshot.status === "completed" && !this.outputValidator.Check(snapshot.output))
    )
      throw new WorkflowExecutionError(
        "WORKFLOW_SNAPSHOT_INVALID",
        "Workflow state or output failed schema validation",
      );
    if (
      (snapshot.status === "running" || snapshot.status === "waiting_for_input") &&
      (!snapshot.stepId || !this.steps.has(snapshot.stepId))
    )
      throw new Error("Invalid Workflow Checkpoint step");
    return snapshot as WorkflowSnapshot<TState, TOutput>;
  }

  private async save(
    current: WorkflowSnapshot<TState, TOutput>,
    value: WorkflowSnapshot<TState, TOutput>,
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    const candidate = { ...value, revision: current.revision + 1 };
    if (candidate.status !== "running") delete candidate.executionState;
    if (candidate.status !== "waiting_for_input") delete candidate.prompt;
    const next = this.validate(candidate, current.sessionId);
    let committed: boolean;
    try {
      committed = await this.checkpointStore.compareAndSwap(
        current.runId,
        current.revision,
        jsonClone(next),
      );
    } catch {
      return this.confirmCommit(next);
    }
    if (!committed) throw new WorkflowCheckpointConflictError();
    return next;
  }

  private async confirmCommit(
    next: WorkflowSnapshot<TState, TOutput>,
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    try {
      const stored = await this.checkpointStore.load(next.runId);
      if (isDeepStrictEqual(stored, next)) return next;
    } catch {
      // 读回失败不能证明未提交，不重试 CAS 或业务动作。
    }
    throw new WorkflowCheckpointCommitError(next.runId, next.revision);
  }

  private async advance(
    snapshot: WorkflowSnapshot<TState, TOutput>,
    input: string | undefined,
    options: WorkflowRunOptions,
  ): Promise<WorkflowSnapshot<TState, TOutput>> {
    let current = snapshot;
    const signal = options.signal;
    const usage = emptyWorkflowUsage();
    const identity = () => ({
      sessionId: current.sessionId,
      taskId: current.taskId,
      ...(current.parentRunId ? { parentRunId: current.parentRunId } : {}),
      workflowId: current.workflowId,
      runId: current.runId,
      revision: current.revision,
      stepId: current.stepId,
    });
    const emit = (event: WorkflowTraceEvent) => {
      try {
        options.onEvent?.(structuredClone(event));
      } catch {
        /* 观测不控制执行。 */
      }
    };
    const save = async (value: WorkflowSnapshot<TState, TOutput>) => {
      const totalUsage = { ...usage };
      for (const key of Object.keys(totalUsage) as Array<keyof typeof usage>)
        totalUsage[key] += snapshot.usage[key];
      current = await this.save(current, { ...value, usage: totalUsage });
      emit({ ...identity(), type: "workflow_checkpoint_saved", status: current.status });
      return current;
    };
    const finish = (result: WorkflowSnapshot<TState, TOutput>) => {
      if (result.status === "running") throw new Error("Workflow invocation is still running");
      emit({
        ...identity(),
        type: "workflow_invocation_finished",
        status: result.status,
        ...usage,
      });
      return result;
    };
    const fail = async (code: string, message: string) =>
      finish(await save({ ...current, status: "failed", error: { code, message } }));
    const cancel = async () =>
      finish(await save({ ...current, status: "cancelled", stepId: null }));

    for (
      let count = 0;
      count < (this.options.maxStepsPerInvocation ?? DEFAULT_EXECUTION_LIMITS.workflowSteps);
      count++
    ) {
      if (signal?.aborted) return cancel();
      const { prompt: _prompt, ...base } = current;
      void _prompt;
      await save({ ...base, status: "running", executionState: "executing" });
      const step = this.steps.get(current.stepId!)!;
      const stepIdentity = identity();
      usage.steps++;
      emit({ ...stepIdentity, type: "workflow_step_started" });
      let active = true;
      let result: WorkflowStepResult<TState, TOutput>;
      const services = createStepServices(this.options, {
        memoryContext: options.memoryContext,
        signal,
        writeGuard: options.writeGuard,
        isActive: () => active,
        usage,
        identity: stepIdentity,
        emit,
      });
      try {
        result = await raceWithAbort(
          Promise.resolve().then(() => {
            if (signal?.aborted) throw new RunCancelledError();
            return step.run({
              runId: current.runId,
              revision: current.revision,
              state: jsonClone(current.state),
              input: count === 0 ? input : undefined,
              ...(count === 0 && options.inputResultId
                ? { inputResultId: options.inputResultId }
                : {}),
              ...(count === 0 && options.formSubmission
                ? { formSubmission: options.formSubmission }
                : {}),
              ...(count === 0 && options.selection ? { selection: options.selection } : {}),
              ...(options.timeContext ? { timeContext: options.timeContext } : {}),
              signal,
              startContext: jsonClone(current.startContext),
              services: services.services,
              executeTool: services.executeTool,
            });
          }),
          signal,
        );
      } catch (error) {
        if (signal?.aborted) return cancel();
        if (error instanceof WorkflowCheckpointConflictError) throw error;
        return fail(
          error instanceof WorkflowExecutionError ? error.code : "WORKFLOW_STEP_FAILED",
          error instanceof WorkflowExecutionError
            ? error.message
            : "Workflow step execution failed",
        );
      } finally {
        active = false;
      }
      if (signal?.aborted) return cancel();
      try {
        result = jsonClone(result);
        if (!result || !["next", "wait", "complete", "fail"].includes(result.kind))
          return fail("WORKFLOW_RESULT_INVALID", "Invalid Workflow step result");
        if (!this.stateValidator.Check(result.state))
          return fail("WORKFLOW_STATE_INVALID", "Workflow step state failed schema validation");
        if (result.kind === "complete" && !this.outputValidator.Check(jsonClone(result.output)))
          return fail("WORKFLOW_OUTPUT_INVALID", "Workflow output failed schema validation");
      } catch {
        return fail("WORKFLOW_STATE_INVALID", "Workflow data is not serializable");
      }
      emit({ ...stepIdentity, type: "workflow_step_finished", outcome: result.kind });
      switch (result.kind) {
        case "next":
          if (!this.steps.has(result.nextStep))
            return fail("UNKNOWN_NEXT_STEP", `Unknown next step: ${result.nextStep}`);
          await save({
            ...current,
            state: result.state,
            stepId: result.nextStep,
            executionState: "ready",
          });
          break;
        case "wait":
          if (!this.steps.has(result.resumeAt))
            return fail("UNKNOWN_RESUME_STEP", `Unknown resume step: ${result.resumeAt}`);
          return finish(
            await save({
              ...current,
              state: result.state,
              status: "waiting_for_input",
              stepId: result.resumeAt,
              prompt: result.prompt,
            }),
          );
        case "complete":
          return finish(
            await save({
              ...current,
              state: result.state,
              status: "completed",
              stepId: null,
              output: result.output,
            }),
          );
        case "fail":
          return finish(
            await save({ ...current, state: result.state, status: "failed", error: result.error }),
          );
      }
    }
    return fail("WORKFLOW_STEP_LIMIT", "Workflow step limit exceeded");
  }
}
