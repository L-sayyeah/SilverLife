import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentRuntime, AgentRunResult } from "../agent/runtime.ts";
import { ToolNotExposedError } from "../agent/runtime.ts";
import type { AgentRunStatus } from "../agent/trace.ts";
import type { AgentMessage } from "../agent/types.ts";
import { raceWithAbort } from "../agent/abort.ts";
import { createContextState } from "../agent/context-state.ts";
import type { AgentRunOptions } from "../agent/runtime.ts";
import { WorkflowRegistry, type WorkflowTurn, type WorkflowOptions } from "../workflow/registry.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import type { WorkflowTraceEvent } from "../workflow/trace.ts";
import {
  InMemorySessionMemoryStore,
  type SessionMemoryStore,
  type ConversationInteraction,
  type AgentContextCache,
} from "../memory/session-store.ts";
import { workflowContextFromHistory, projectWorkflowResult } from "../memory/projection.ts";
import { withConversationContext } from "../agent/memory-context.ts";
import type { JsonValue } from "../memory/json.ts";
import { ToolResultCache } from "../tools/result-cache.ts";
import { getSessionScope, type SessionScope } from "./session-scope.ts";
import { WorkflowCheckpointCommitError } from "../workflow/errors.ts";
import { LLMRequestError, llmFailureMessage } from "../llm/errors.ts";
import { routingTask } from "../routing/state.ts";
import { UNCONFIRMED_ACTION_REPLY, unfinishedTaskReply } from "../config/prompts.ts";

type ReplySource = "agent" | "workflow" | "session";
class WorkflowSelectionError extends Error {
  constructor() {
    super("Workflow selection is stale or ambiguous");
    this.name = "WorkflowSelectionError";
  }
}
export interface SessionReply {
  readonly source: ReplySource;
  readonly status: AgentRunStatus | "waiting_for_input" | "failed";
  readonly text: string;
  readonly taskId?: string;
  readonly workflowId?: string;
  readonly runId?: string;
  readonly revision?: number;
  readonly facts?: Readonly<Record<string, JsonValue>>;
}
export type SessionInteraction = ConversationInteraction;
export type SessionTraceEvent =
  | WorkflowTraceEvent
  | { type: "session_agent_started"; sessionId: string; taskId: string; runId: string }
  | {
      type: "session_agent_finished";
      sessionId: string;
      taskId: string;
      runId: string;
      status: AgentRunStatus;
      modelCalls: number;
      toolCalls: number;
    }
  | {
      type: "workflow_handoff";
      sessionId: string;
      taskId: string;
      parentRunId: string;
      workflowId: string;
    }
  | {
      type: "session_error";
      sessionId: string;
      taskId?: string;
      workflowId?: string;
      source: ReplySource;
      errorType: string;
      errorCode?: import("../llm/errors.ts").LLMRequestErrorCode;
    };

export interface SilverLifeSessionOptions {
  id?: string;
  memoryStore?: SessionMemoryStore;
  isWorkflowAllowed?: (workflowId: string) => boolean;
  onEvent?: (event: SessionTraceEvent) => void;
}

/** 对话事件、Agent 缓存、业务 Checkpoint 分开保存；恢复依赖 Store 中的身份和版本。 */
export class SilverLifeSession {
  readonly id: string;
  private history: AgentMessage[];
  private contextState;
  private activeToolNames: string[];
  private readonly resultCache = new ToolResultCache();
  // 取消、失败和 /reset 均不清除尚未核实的写入状态。
  private readonly scope: SessionScope;
  private readonly memory: SessionMemoryStore;

  constructor(
    private readonly agent: Pick<AgentRuntime, "run">,
    private readonly workflows: WorkflowRegistry,
    private readonly handoff: WorkflowHandoff,
    private readonly options: SilverLifeSessionOptions = {},
  ) {
    this.id = options.id ?? randomUUID();
    this.memory = options.memoryStore ?? new InMemorySessionMemoryStore();
    this.scope = getSessionScope(this.memory, this.id);
    const cache = this.memory.loadAgentContext(this.id);
    this.history = cache?.messages ?? [];
    this.contextState = cache?.contextState ?? createContextState();
    this.activeToolNames = cache?.activeToolNames ?? [];
  }
  getTranscript(): SessionInteraction[] {
    return this.memory.list(this.id);
  }
  getAgentRuns(): AgentRunResult[] {
    return this.memory.listAgentRuns(this.id);
  }

  getRecentUserInputs(): string[] {
    return (this.memory.loadAgentContext(this.id)?.messages ?? [])
      .filter((m) => m.role === "user")
      .slice(-4)
      .map((m) => m.content!.slice(0, 240));
  }

  getAgentContextMessages(): AgentMessage[] {
    return structuredClone(this.memory.loadAgentContext(this.id)?.messages ?? []);
  }

  async reset(): Promise<void> {
    if (this.scope.controller) throw new Error("Session is busy");
    this.scope.controller = new AbortController();
    try {
      await this.cancelWaiting();
      try {
        this.memory.clear(this.id);
      } catch {
        if (
          this.memory.loadAgentContext(this.id) !== undefined ||
          this.memory.list(this.id).length ||
          this.memory.listAgentRuns(this.id).length
        )
          throw new Error("Session reset could not be confirmed");
      }
      delete this.scope.pendingCache;
      delete this.scope.pendingReply;
      delete this.scope.pendingCheckpoint;
      this.restoreCache();
      this.resultCache.clear();
      this.handoff.clear();
    } finally {
      this.scope.controller = null;
    }
  }

  /** Adapter for M1/M2: restore the committed DB context, then retain Workflow routing. */
  async run(input: string, previousMessages: AgentMessage[], options: AgentRunOptions = {}) {
    if (this.scope.controller) throw new Error("Session is busy");
    this.memory.saveAgentContext(this.id, {
      messages: structuredClone(previousMessages),
      contextState: structuredClone(options.contextState ?? createContextState()),
      activeToolNames: [...this.activeToolNames],
    });
    const reply = await this.handle(input, options);
    const cache = this.memory.loadAgentContext(this.id);
    const messages = structuredClone(cache?.messages ?? previousMessages);
    const completed = reply.status === "completed" || reply.status === "waiting_for_input";
    if (completed && messages.at(-1)?.content !== reply.text)
      messages.push({ role: "assistant", content: reply.text });
    return {
      status: completed ? "completed" : reply.status,
      text: reply.text,
      messages,
      contextState: cache?.contextState ?? createContextState(),
    };
  }

  async handle(input: string, options: AgentRunOptions = {}): Promise<SessionReply> {
    if (input.trim() === "/cancel") {
      this.scope.controller?.abort();
      if (!this.scope.controller) await this.cancelWaiting();
      this.handoff.clear();
      return this.record(input, {
        source: "session",
        status: "cancelled",
        text: "已取消当前任务。",
      });
    }
    if (this.scope.controller) throw new Error("Session is busy");
    if (!input.trim()) throw new Error("User input cannot be empty");
    const controller = new AbortController();
    this.scope.controller = controller;
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    let source: ReplySource = "agent";
    let workflowId: string | undefined;
    let agentCommitted = false;
    let taskId: string = randomUUID();
    try {
      const invocationMemory = withConversationContext(
        options.memoryContext,
        options.routing?.conversation,
      );
      if (this.scope.pendingCache) {
        this.saveCache(this.scope.pendingCache);
        const reply = this.scope.pendingReply ?? {
          source: "session" as const,
          status: "completed" as const,
          text: "上一轮上下文已恢复。本次仅恢复存储，请重新发送后续需求。",
        };
        delete this.scope.pendingReply;
        return this.record(input, reply);
      }
      this.restoreCache();
      const pending = this.scope.pendingCheckpoint;
      if (pending) {
        source = "workflow";
        workflowId = pending.workflowId;
        const stored = await this.workflows.checkpoints.load(pending.runId);
        if (!stored) {
          delete this.scope.pendingCheckpoint;
          throw new Error("Workflow creation was not committed");
        }
        const registration = this.workflows.get(pending.workflowId);
        if (!registration?.recover || !this.isAllowed(pending.workflowId))
          throw new Error("Workflow recovery unavailable or not allowed");
        taskId = stored.taskId;
        const turn = await this.invokeWorkflow(
          registration.recover(stored.runId, stored.revision, {
            signal,
            sessionId: this.id,
            taskId,
            writeGuard: this.scope.writeGuard,
            onEvent: (event) => this.emit(event),
            ...(invocationMemory ? { memoryContext: invocationMemory } : {}),
          }),
          pending.workflowId,
          signal,
        );
        delete this.scope.pendingCheckpoint;
        return this.publishWorkflow(input, pending.workflowId, turn, false, signal);
      }
      const routing = options.routing;
      if (routing?.control && routing.task) {
        await this.controlTask(routing.task.ref, routing.task.revision, routing.control);
      }
      if (routing?.reply) {
        if (signal.aborted)
          return this.record(input, {
            source: "session",
            status: "cancelled",
            text: "已停止本次回复。",
          });
        const rejected =
          routing.decision === "blocked" &&
          (routing.reason === "state_unconfirmed" || routing.reason === "invalid_input");
        const reply: SessionReply = {
          source: "session",
          status: rejected ? "failed" : "completed",
          text: routing.reply,
        };
        if (!rejected) this.projectWorkflow(input, reply, true);
        return this.record(input, reply);
      }
      const waiting = [
        ...(await this.workflows.checkpoints.listWaiting(this.id)),
        ...(await this.workflows.checkpoints.listRunning(this.id)),
      ];
      const available = [];
      for (const task of waiting)
        if (!(await this.workflows.checkpoints.isPaused?.(task.runId))) available.push(task);
      if (!options.bypassWaitingWorkflow && !options.workflowTask && available.length > 1)
        throw new WorkflowSelectionError();
      const selected = options.workflowTask;
      const active = options.bypassWaitingWorkflow
        ? undefined
        : selected
          ? waiting.find((x) => x.runId === selected.runId && x.revision === selected.revision)
          : available[0];
      if (selected && !active) throw new WorkflowSelectionError();
      if (
        selected &&
        active?.status === "waiting_for_input" &&
        this.workflows.checkpoints.setPaused &&
        !(await this.workflows.checkpoints.setPaused(active.runId, active.revision, false))
      )
        throw new WorkflowSelectionError();
      if (active) taskId = active.taskId;
      if (signal.aborted) {
        await this.cancelWaiting();
        return this.record(input, {
          source: "session",
          status: "cancelled",
          text: "已取消当前任务。",
          taskId,
        });
      }
      const executionOptions: WorkflowOptions = {
        ...(invocationMemory ? { memoryContext: invocationMemory } : {}),
        ...(options.inputResultId ? { inputResultId: options.inputResultId } : {}),
        ...(options.formSubmission ? { formSubmission: options.formSubmission } : {}),
        ...(options.workflowSelection ? { selection: options.workflowSelection } : {}),
        ...(options.timeContext ? { timeContext: options.timeContext } : {}),
        signal,
        sessionId: this.id,
        taskId,
        onEvent: (event) => this.emit(event),
        writeGuard: this.scope.writeGuard,
      };
      if (!active && options.inputResultId) {
        source = "workflow";
        workflowId = "task-input";
        const workflow = this.workflows.get(workflowId);
        if (!workflow || !this.isAllowed(workflowId)) throw new WorkflowSelectionError();
        const turn = await this.invokeWorkflow(
          workflow.start(input, {
            ...executionOptions,
            startContext: workflowContextFromHistory(this.id, input, this.history),
          }),
          workflowId,
          signal,
        );
        return this.publishWorkflow(input, workflowId, turn, true, signal);
      }
      if (active) {
        source = "workflow";
        workflowId = active.workflowId;
        const registration = this.workflows.get(active.workflowId);
        if (!registration || !this.isAllowed(active.workflowId))
          throw new Error("Workflow unavailable or not allowed");
        if (
          active.status === "running" &&
          (active.executionState !== "ready" || !registration.recover)
        )
          return this.record(input, {
            source: "workflow",
            status: "failed",
            taskId,
            workflowId,
            runId: active.runId,
            revision: active.revision,
            text: UNCONFIRMED_ACTION_REPLY,
          });
        const turn = await this.invokeWorkflow(
          active.status === "running"
            ? registration.recover!(active.runId, active.revision, executionOptions)
            : registration.resume(active.runId, active.revision, input, executionOptions),
          active.workflowId,
          signal,
        );
        return this.publishWorkflow(input, active.workflowId, turn, true, signal);
      }
      this.handoff.clear();
      if (/刷新|重新查询|重新解析/u.test(input)) this.resultCache.clear();
      const agentRunId = randomUUID();
      const handoffHistory = this.history;
      this.emit({ type: "session_agent_started", sessionId: this.id, taskId, runId: agentRunId });
      const result = await raceWithAbort(
        this.agent.run(input, structuredClone(this.history), {
          signal,
          contextState: structuredClone(this.contextState),
          ...(options.images ? { images: options.images } : {}),
          ...(options.resolveImage ? { resolveImage: options.resolveImage } : {}),
          ...(options.memoryContext ? { memoryContext: options.memoryContext } : {}),
          ...(options.timeContext ? { timeContext: options.timeContext } : {}),
          ...(options.routing ? { routing: options.routing } : {}),
          activeToolNames: [...this.activeToolNames],
          resultCache: this.resultCache,
          writeGuard: this.scope.writeGuard,
        }),
        signal,
      );
      this.diagnostic(() => this.memory.appendAgentRun(this.id, result));
      this.emit({
        type: "session_agent_finished",
        sessionId: this.id,
        taskId,
        runId: agentRunId,
        status: result.status,
        modelCalls: result.modelCalls,
        toolCalls: result.toolCalls,
      });
      if (signal.aborted || result.status !== "completed") {
        this.resultCache.clear();
        return this.record(input, {
          source: "agent",
          status: signal.aborted ? "cancelled" : result.status,
          text: unfinishedTaskReply(signal.aborted ? "cancelled" : result.status),
          taskId,
        });
      }
      this.saveCache({
        messages: result.messages.filter((message) => message.role !== "system"),
        contextState: result.contextState,
        activeToolNames: [...(result.activeToolNames ?? [])],
      });
      agentCommitted = true;
      const requested = this.handoff.take();
      const inputResultId = this.handoff.takeInputResultId();
      if (!requested)
        return this.record(input, {
          source: "agent",
          status: "completed",
          text: result.text ?? "",
          taskId,
        });

      source = "workflow";
      workflowId = requested;
      this.emit({
        type: "workflow_handoff",
        sessionId: this.id,
        taskId,
        parentRunId: agentRunId,
        workflowId: requested,
      });
      const workflow = this.workflows.get(requested);
      if (!workflow || !this.isAllowed(requested))
        throw new Error("Workflow unavailable or not allowed");
      const turn = await this.invokeWorkflow(
        workflow.start(input, {
          ...executionOptions,
          ...(inputResultId ? { inputResultId } : {}),
          parentRunId: agentRunId,
          startContext: workflowContextFromHistory(this.id, input, handoffHistory),
        }),
        requested,
        signal,
      );
      return this.publishWorkflow(input, requested, turn, false, signal);
    } catch (error) {
      this.resultCache.clear();
      if (workflowId && error instanceof WorkflowCheckpointCommitError)
        this.scope.pendingCheckpoint = { workflowId, runId: error.runId };
      this.emit({
        type: "session_error",
        sessionId: this.id,
        taskId,
        ...(workflowId ? { workflowId } : {}),
        source,
        errorType: error instanceof Error ? error.name : "UnknownError",
        ...(error instanceof LLMRequestError ? { errorCode: error.code } : {}),
      });
      const reply: SessionReply = {
        source,
        taskId,
        status: signal.aborted ? "cancelled" : "failed",
        text: signal.aborted
          ? "已取消当前任务。"
          : error instanceof LLMRequestError
            ? llmFailureMessage(error) +
              (options.images?.length && error.code === "LLM_REQUEST_REJECTED"
                ? " 当前模型未接受图片请求，请确认所选模型支持图片输入，或改发文字。"
                : "")
            : error instanceof WorkflowSelectionError
              ? "原任务的状态已变化，或有多个等待任务。请从任务卡选择要继续的任务，再发送补充信息。"
              : error instanceof ToolNotExposedError
                ? "这次查询暂时用不了，已停止处理。请稍后再试；若刚才涉及保存，请先查看记录。"
                : UNCONFIRMED_ACTION_REPLY,
        ...(workflowId ? { workflowId } : {}),
      };
      if (source === "workflow" && !this.scope.pendingCache)
        this.diagnostic(() => this.projectWorkflow(input, reply, !agentCommitted));
      return this.record(input, reply);
    } finally {
      this.handoff.clear();
      this.scope.controller = null;
    }
  }

  private async invokeWorkflow(
    task: Promise<WorkflowTurn>,
    id: string,
    signal: AbortSignal,
  ): Promise<WorkflowTurn> {
    // 即使外层取消先返回，晚到的 waiting 也必须持久化为 cancelled。
    const guarded = task.then(async (turn) => {
      if (signal.aborted && turn.status === "waiting_for_input")
        return this.workflows.get(id)!.cancel(turn.runId, turn.revision, { sessionId: this.id });
      return turn;
    });
    return raceWithAbort(guarded, signal);
  }
  private async cancelWaiting(): Promise<void> {
    const running = await this.workflows.checkpoints.listRunning(this.id);
    if (running.some((snapshot) => snapshot.executionState !== "ready"))
      throw new Error("Workflow outcome requires verification before reset or cancellation");
    for (const snapshot of [
      ...(await this.workflows.checkpoints.listWaiting(this.id)),
      ...running,
    ]) {
      const registration = this.workflows.get(snapshot.workflowId);
      if (registration)
        await registration.cancel(snapshot.runId, snapshot.revision, { sessionId: this.id });
      else throw new Error("Cannot cancel an unknown Workflow");
    }
  }
  private isAllowed(id: string): boolean {
    return this.workflows.get(id) !== undefined && (this.options.isWorkflowAllowed?.(id) ?? true);
  }
  private publishWorkflow(
    input: string,
    id: string,
    turn: WorkflowTurn,
    addUser: boolean,
    signal: AbortSignal,
  ): SessionReply {
    const reply: SessionReply = {
      source: "workflow",
      workflowId: id,
      ...turn,
      ...(signal.aborted ? { status: "cancelled", text: "已停止这项任务。" } : {}),
    };
    try {
      this.projectWorkflow(input, reply, addUser);
    } catch (error) {
      this.scope.pendingReply = reply;
      throw error;
    }
    return this.record(input, reply);
  }
  private projectWorkflow(input: string, reply: SessionReply, addUser: boolean): void {
    const messages = structuredClone(this.history);
    if (addUser) messages.push({ role: "user", content: input });
    messages.push(projectWorkflowResult(reply));
    this.saveCache({
      messages,
      contextState: this.contextState,
      activeToolNames: this.activeToolNames,
    });
  }
  private saveCache(cache: AgentContextCache): void {
    const candidate = structuredClone(cache);
    this.scope.pendingCache = candidate;
    try {
      this.memory.saveAgentContext(this.id, structuredClone(candidate));
    } catch {
      if (!isDeepStrictEqual(this.memory.loadAgentContext(this.id), candidate))
        throw new Error("Session context commit could not be confirmed");
    }
    this.history = structuredClone(candidate.messages);
    this.contextState = structuredClone(candidate.contextState);
    this.activeToolNames = [...(candidate.activeToolNames ?? [])];
    delete this.scope.pendingCache;
  }
  private restoreCache(): void {
    const cache = this.memory.loadAgentContext(this.id);
    this.history = structuredClone(cache?.messages ?? []);
    this.contextState = structuredClone(cache?.contextState ?? createContextState());
    this.activeToolNames = [...(cache?.activeToolNames ?? [])];
  }
  private diagnostic(write: () => void): void {
    try {
      write();
    } catch {
      this.emit({
        type: "session_error",
        sessionId: this.id,
        source: "session",
        errorType: "SessionMemoryWriteError",
      });
    }
  }
  private record(input: string, reply: SessionReply): SessionReply {
    this.diagnostic(() => this.memory.append(this.id, { input, ...reply }));
    return reply;
  }
  private emit(event: SessionTraceEvent): void {
    try {
      this.options.onEvent?.(structuredClone(event));
    } catch {
      /* 观察者不改变会话状态。 */
    }
  }

  async hasWaitingWorkflow(): Promise<boolean> {
    return (await this.workflows.checkpoints.listWaiting(this.id)).length > 0;
  }

  async tasks(includeRouting = false) {
    const store = this.workflows.checkpoints;
    const rows = [...(await store.listWaiting(this.id)), ...(await store.listRunning(this.id))];
    return Promise.all(
      rows.map(async (s) => ({
        runId: s.runId,
        taskId: s.taskId,
        workflowId: s.workflowId,
        revision: s.revision,
        status: s.status,
        prompt: s.prompt ?? "",
        ...(s.workflowId === "task-input" &&
        s.state &&
        typeof s.state === "object" &&
        "resultId" in s.state &&
        typeof s.state.resultId === "string"
          ? {
              ...("inputKind" in s.state && s.state.inputKind === "task_form"
                ? { formResultId: s.state.resultId }
                : { choiceResultId: s.state.resultId }),
            }
          : {}),
        ...(s.workflowId === "trip-planning" &&
        s.state &&
        typeof s.state === "object" &&
        "choiceResultId" in s.state &&
        typeof s.state.choiceResultId === "string"
          ? { choiceResultId: s.state.choiceResultId }
          : {}),
        paused: (await store.isPaused?.(s.runId)) ?? false,
        needsVerification: s.status === "running" && s.executionState !== "ready",
        ...(includeRouting ? { routing: routingTask(s) } : {}),
      })),
    );
  }
  async manageTask(runId: string, revision: number, action: "pause" | "cancel") {
    if (this.scope.controller) throw new Error("Session is busy");
    await this.controlTask(runId, revision, action);
    return this.tasks();
  }
  private async controlTask(runId: string, revision: number, action: "pause" | "cancel") {
    const s = await this.workflows.checkpoints.load(runId);
    if (!s || s.sessionId !== this.id || s.revision !== revision)
      throw new Error("Workflow selection is stale or unavailable");
    if (s.status === "running" && s.executionState !== "ready")
      throw new Error("Workflow outcome requires verification");
    if (action === "cancel") {
      const reg = this.workflows.get(s.workflowId);
      if (!reg) throw new Error("Workflow unavailable");
      await reg.cancel(runId, revision, { sessionId: this.id });
    } else if (!(await this.workflows.checkpoints.setPaused?.(runId, revision, true)))
      throw new Error("Workflow cannot be paused at this boundary");
  }
}
