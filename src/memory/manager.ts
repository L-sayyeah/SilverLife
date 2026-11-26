import type { PgConversationStore } from "./persistence/conversation-store.js";
import type { PgSessionRepository } from "./persistence/session-repository.js";
import type { PgAgentContextStore } from "./persistence/context-store.js";
import type { AgentMessage } from "../agent/types.ts";
import type { ContextState } from "../agent/context-state.ts";
import type { RunMemoryContext } from "../agent/memory-context.ts";
import type { RuntimeMemoryContextLoader } from "./runtime-context.ts";
import { RunCancelledError } from "../agent/abort.ts";
import { MemoryConflictError, type MemoryPrincipal, type TurnRecord } from "./persistence/types.js";
import {
  prepareAgentContext,
  decodeRuntimeContextState,
  type AgentContextDraft,
  type StoredAgentMessage,
} from "./context/types.js";

export type ConversationHistoryMessage = { role: "user" | "assistant"; content: string };
export interface ConversationAgent<TState = ContextState> {
  run(
    userInput: string,
    previousMessages: StoredAgentMessage[],
    options?: {
      images?: import("../agent/images.ts").UserImage[];
      resolveImage?: import("../agent/images.ts").ImageResolver;
      routing?: import("../routing/types.ts").RoutingDecision;
      signal?: AbortSignal;
      contextState?: TState;
      memoryContext?: RunMemoryContext;
      timeContext?: { referenceAt: string; timeZone: string };
      bypassWaitingWorkflow?: boolean;
      workflowTask?: { runId: string; revision: number };
      workflowSelection?: import("../domains/travel/types.ts").RouteSelection;
      inputResultId?: string;
      formSubmission?: import("../domains/task-form.ts").FormSubmission;
    },
  ): Promise<{
    status: string;
    text: string | null;
    /** AgentRuntime.run() returns this complete trace (including system role). */
    messages?: AgentMessage[];
    contextState?: TState;
  }>;
}
export interface AnswerResult {
  readonly turn: TurnRecord;
  readonly executed: boolean;
}

/**
 * M1 + M2: successful visible reply and full Agent ContextState commit atomically.
 * Other M1 callers without contextStore retain their original behavior.
 */
export class PersistentConversationService<TState = ContextState> {
  constructor(
    readonly sessions: PgSessionRepository,
    readonly conversations: PgConversationStore,
    private readonly agent: ConversationAgent<TState>,
    private readonly options: {
      contextStore?: PgAgentContextStore;
      memoryContextLoader?: RuntimeMemoryContextLoader;
      /** Return undefined if persisted ContextState is incompatible with this runtime version. */
      decodeContextState?: (value: unknown) => TState | undefined;
    } = {},
  ) {}

  async answer(
    principal: MemoryPrincipal,
    sessionId: string,
    requestId: string,
    input: string,
    options: {
      routing?: import("../routing/types.ts").RoutingDecision;
      images?: import("../agent/images.ts").ImageUpload[];
      resolveImage?: import("../agent/images.ts").ImageResolver;
      signal?: AbortSignal;
      recallHistory?: boolean;
      recallMode?: import("./intent.ts").HistoryRecallMode;
      onHistory?: (
        hits: readonly import("./retrieval/types.ts").HistoryMemoryHit[],
        truncated: boolean,
      ) => Promise<void> | void;
      timeContext?: { referenceAt: string; timeZone: string };
      bypassWaitingWorkflow?: boolean;
      workflowTask?: { runId: string; revision: number };
      workflowSelection?: import("../domains/travel/types.ts").RouteSelection;
      inputResultId?: string;
      formSubmission?: import("../domains/task-form.ts").FormSubmission;
    } = {},
  ): Promise<AnswerResult> {
    const start = await this.conversations.startTurn(principal, sessionId, {
      requestId,
      input,
      source: "agent",
      ...(options.images?.length ? { images: options.images } : {}),
    });
    if (!start.created) return { turn: start.turn, executed: false };

    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    let heartbeatError: unknown;
    let heartbeat: Promise<void> | undefined;
    const timer = setInterval(
      () => {
        if (heartbeat) return;
        heartbeat = this.conversations
          .renewLease(principal, sessionId, requestId)
          .catch((error: unknown) => {
            heartbeatError = error;
            controller.abort();
          })
          .finally(() => {
            heartbeat = undefined;
          });
      },
      Math.max(1000, Math.floor((this.conversations.leaseSeconds * 1000) / 3)),
    );
    timer.unref();

    let result: Awaited<ReturnType<ConversationAgent<TState>["run"]>> | undefined;
    let snapshot: AgentContextDraft<TState> | undefined;
    let runError: unknown;
    let runFailed = false;
    try {
      // The current pending user message is not included in committed history.
      const saved = await this.options.contextStore?.loadCurrent<unknown>(principal, sessionId);
      const decoded = saved
        ? this.options.decodeContextState
          ? this.options.decodeContextState(saved.contextState)
          : (decodeRuntimeContextState(saved.contextState) as TState | undefined)
        : undefined;
      const runtimeState = this.options.decodeContextState
        ? undefined
        : decodeRuntimeContextState(decoded);
      const useSaved = Boolean(
        saved &&
        decoded !== undefined &&
        (!runtimeState ||
          runtimeState.compactedTurnCount <=
            saved.messages.filter((m) => m.role === "user").length),
      );
      const history: StoredAgentMessage[] =
        useSaved && saved
          ? [...saved.messages]
          : (await this.conversations.getCompletedHistory(principal, sessionId, 48)).map((m) => ({
              role: m.role,
              content: m.content,
              ...(m.images?.length ? { images: m.images } : {}),
            }));
      if (signal.aborted) throw new RunCancelledError();
      const memoryContext = await this.options.memoryContextLoader?.load(
        principal,
        sessionId,
        input,
        options.recallHistory === true,
        { mode: options.recallMode, onHistory: options.onHistory },
      );
      if (signal.aborted) throw new RunCancelledError();
      result = await this.agent.run(input, history, {
        signal,
        ...(options.images?.length
          ? {
              images: await this.conversations.getImageReferences(
                principal,
                sessionId,
                start.turn.id,
              ),
            }
          : {}),
        resolveImage:
          options.resolveImage ??
          (async (image, imageSignal) => {
            imageSignal?.throwIfAborted();
            const stored = await this.conversations.getImage(principal, sessionId, image.id);
            if (!stored || stored.image.mimeType !== image.mimeType)
              throw new Error("IMAGE_CONTENT_UNAVAILABLE");
            imageSignal?.throwIfAborted();
            return `data:${image.mimeType};base64,${stored.data.toString("base64")}`;
          }),
        ...(options.routing ? { routing: options.routing } : {}),
        ...(options.timeContext ? { timeContext: options.timeContext } : {}),
        ...(options.bypassWaitingWorkflow ? { bypassWaitingWorkflow: true } : {}),
        ...(options.workflowTask ? { workflowTask: options.workflowTask } : {}),
        ...(options.workflowSelection ? { workflowSelection: options.workflowSelection } : {}),
        ...(options.inputResultId ? { inputResultId: options.inputResultId } : {}),
        ...(options.formSubmission ? { formSubmission: options.formSubmission } : {}),
        ...(memoryContext ? { memoryContext } : {}),
        ...(useSaved ? { contextState: decoded as TState } : {}),
      });
      if (
        this.options.contextStore &&
        !signal.aborted &&
        result.status === "completed" &&
        result.text?.trim()
      ) {
        if (!result.messages || result.contextState === undefined)
          throw new Error("AGENT_CONTEXT_RESULT_MISSING");
        snapshot = prepareAgentContext(result.messages, result.contextState, input, result.text, {
          retainRuntimeHistory: this.options.decodeContextState === undefined,
        });
      }
    } catch (error) {
      runFailed = true;
      runError = error;
    } finally {
      clearInterval(timer);
      if (heartbeat) await heartbeat;
    }
    if (heartbeatError) {
      throw new MemoryConflictError("TURN_LEASE_LOST");
    }
    if (runFailed) {
      await this.conversations.finishTurn(principal, sessionId, {
        requestId,
        status: signal.aborted ? "cancelled" : "failed",
        errorCode: signal.aborted ? "AGENT_CANCELLED" : "AGENT_FAILED",
      });
      throw runError;
    }
    const status =
      !signal.aborted && result?.status === "completed" && result.text?.trim()
        ? "completed"
        : result?.status === "cancelled" || signal.aborted
          ? "cancelled"
          : "failed";
    const output = result?.text ?? undefined;
    const turn = await this.conversations.finishTurn(
      principal,
      sessionId,
      {
        requestId,
        status,
        ...(output ? { output } : {}),
        ...(status === "failed" ? { errorCode: "AGENT_NOT_COMPLETED" } : {}),
        ...(status === "cancelled" ? { errorCode: "AGENT_CANCELLED" } : {}),
      },
      status === "completed" && this.options.contextStore && snapshot
        ? { contextStore: this.options.contextStore, contextSnapshot: snapshot }
        : {},
    );
    return { turn, executed: true };
  }
}
