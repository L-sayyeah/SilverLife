import { randomUUID } from "node:crypto";
import { decodeImageUploads, type DecodedImage } from "../memory/image-input.ts";
import type { UserImage, ImageUpload, ImageResolver } from "../agent/images.ts";
import type { prepareRuntimeFactory } from "./runtime-factory.ts";
import type { preparePersistentMemory } from "./persistent-memory.ts";
import type { SilverLifeSession } from "./session.ts";
import { createSessionTraceBridge } from "../observability/session-trace.ts";
import type { PutProfileFact, ProfileFactKey } from "../memory/profile/types.ts";
import { assertIdentity } from "../memory/persistence/types.ts";
import { AgendaError, type AgendaContext } from "../domains/agenda/types.ts";
import { canonicalHash } from "../domains/agenda/service.ts";
import { validTimeZone } from "../domains/agenda/time.ts";
import { holidayCalendar } from "../domains/agenda/holidays.ts";
import type { HealthListQuery } from "../domains/health/types.ts";
import { createAgendaTools, AGENDA_POLICY_RULES } from "../tools/domain-tools/agenda.ts";
import { ToolRegistry, ToolExecutionError } from "../tools/registry.ts";
import { ToolExecutor } from "../tools/executor.ts";
import { PolicyEngine } from "../policy/engine.ts";
import { ReminderService } from "../domains/reminders/service.ts";
import { BusinessResultStore, resultSummary } from "../domains/results.ts";
import { PgWorkflowCheckpointStore } from "../memory/pg-checkpoint.ts";
import { isTripContinuation, explicitRoute } from "../domains/travel/input.ts";
import {
  tokenizeMemoryQuery,
  keywordMatches,
  type HistoryMemoryHit,
} from "../memory/retrieval/types.ts";
import { readHistorySources } from "../domains/history.ts";
import type { RoutingDecision } from "../routing/types.ts";
import {
  isLocalTravelRecall,
  needsConversationContext,
  projectConversationContext,
  selectConversationResult,
  recentConversationMessages,
} from "../routing/conversation.ts";
import { toolResultReferences } from "../memory/tool-results.ts";
import { RunCancelledError } from "../agent/abort.ts";
import { UNCONFIRMED_ACTION_REPLY } from "../config/prompts.ts";

type Factory = Awaited<ReturnType<typeof prepareRuntimeFactory>>;
type Memory = Awaited<ReturnType<typeof preparePersistentMemory>>;
export interface ChatSession {
  id: string;
  title: string;
  persistent: boolean;
  updatedAt: string;
}
export type ChatEvent =
  | { type: "artifact"; kind: "action"; actionId: string }
  | { type: "artifact"; kind: "business"; resultId: string }
  | { type: "status"; text: string }
  | { type: "write_verification_required" }
  | {
      type: "approval";
      id: string;
      toolName: string;
      description: string;
      argumentsJson: string;
      expiresAt: string;
    }
  | {
      type: "done";
      text: string;
      status: string;
      metrics?: {
        modelCalls: number;
        routerModelCalls?: number;
        searchCalls: number;
        toolCalls: number;
        mcpAttempts: number;
        elapsedMs: number;
        firstFeedbackMs: number | null;
        historyQueries: number;
        duplicateMcpCalls: number;
      };
    };

export class ChatError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
  ) {
    super(code);
  }
}

interface Operation {
  routing?: RoutingDecision;
  taskId?: string;
  metrics: {
    modelCalls: number;
    routerModelCalls: number;
    searchCalls: number;
    toolCalls: number;
    mcpAttempts: number;
    elapsedMs: number;
    firstFeedbackMs: number | null;
    historyQueries: number;
    duplicateMcpCalls: number;
  };
  agendaContext: AgendaContext;
  historyAllowed: boolean;
  history: readonly HistoryMemoryHit[];
  historyTruncated: boolean;
  remoteCalls: Set<string>;
  controller: AbortController;
  emit: (event: ChatEvent) => void;
  approvals: Map<string, { resolve: (approved: boolean) => void }>;
  done: Promise<void>;
}

/** Local single-user application. Browser input never supplies a MemoryPrincipal. */
export class ChatApplication {
  private readonly localImages = new Map<string, Map<string, DecodedImage>>();
  private readonly local = new Map<string, ChatSession>();
  private readonly runtimes = new Map<string, SilverLifeSession>();
  private readonly businessStores = new Map<string, BusinessResultStore>();
  private readonly operations = new Map<string, Operation>();
  private readonly volatileRequests = new Map<
    string,
    Map<
      string,
      {
        input: string;
        status: string;
        text: string;
        images?: UserImage[];
        imageIdentity?: string;
        createdAt?: string;
      }
    >
  >();
  private memory?: Promise<Memory>;
  private closing = false;

  constructor(
    private readonly options: {
      factory: Promise<Factory>;
      sharedFactory?: boolean;
      memory?: () => Promise<Memory>;
      trace?: (event: object) => void;
      clock?: () => Date;
      timeZone?: string;
      pushPublicKey?: string;
    },
  ) {}

  get storageAvailable() {
    return Boolean(this.options.memory);
  }
  private async storage() {
    if (!this.options.memory) throw new ChatError("MEMORY_NOT_CONFIGURED", 503);
    if (!this.memory)
      this.memory = this.options.memory().catch((error) => {
        this.memory = undefined;
        throw error;
      });
    return this.memory;
  }

  async listSessions(cursor?: string) {
    const local = [...this.local.values()];
    if (!this.storageAvailable) return { items: local, nextCursor: null };
    const m = await this.storage();
    const page = await m.sessions.list(m.principal, { limit: 50, cursor });
    return {
      items: [
        ...(cursor ? [] : local),
        ...page.items.map((s) => ({
          id: s.id,
          title: s.title,
          persistent: true,
          updatedAt: s.updatedAt,
        })),
      ],
      nextCursor: page.nextCursor,
    };
  }

  async createSession(input: {
    title?: string;
    persistent?: boolean;
    consent?: boolean;
  }): Promise<ChatSession> {
    const title = typeof input.title === "string" ? input.title.trim() : "新的对话";
    if (!title || title.length > 200) throw new ChatError("INVALID_SESSION_TITLE");
    if (input.persistent === true) {
      if (input.consent !== true) throw new ChatError("STORAGE_CONSENT_REQUIRED");
      const m = await this.storage();
      const s = await m.sessions.create(m.principal, title);
      return { id: s.id, title: s.title, persistent: true, updatedAt: s.updatedAt };
    }
    if (this.local.size >= 128) throw new ChatError("TOO_MANY_LOCAL_SESSIONS", 429);
    const s = { id: randomUUID(), title, persistent: false, updatedAt: new Date().toISOString() };
    this.local.set(s.id, s);
    return s;
  }

  private async findSession(id: string): Promise<ChatSession> {
    assertIdentity(id, "SESSION_ID");
    const local = this.local.get(id);
    if (local) return local;
    const m = await this.storage();
    const s = await m.sessions.get(m.principal, id);
    return { id: s.id, title: s.title, persistent: true, updatedAt: s.updatedAt };
  }

  async messages(id: string, beforeSeq?: number) {
    const s = await this.findSession(id);
    if (!s.persistent)
      return {
        session: s,
        items: [...(this.volatileRequests.get(id)?.entries() ?? [])].flatMap(([requestId, x]) => [
          {
            id: `${requestId}-u`,
            requestId,
            createdAt: x.createdAt,
            role: "user",
            content: x.input,
            ...(x.images?.length ? { images: x.images } : {}),
          },
          {
            id: `${requestId}-a`,
            requestId,
            createdAt: x.createdAt,
            role: "assistant",
            content: x.text,
          },
        ]),
        nextCursor: null,
      };
    const m = await this.storage();
    return {
      session: s,
      ...(await m.conversations.listMessages(m.principal, id, { limit: 50, beforeSeq })),
    };
  }

  async rename(id: string, title: string) {
    if (typeof title !== "string" || !title.trim() || title.length > 200)
      throw new ChatError("INVALID_SESSION_TITLE");
    const s = await this.findSession(id);
    if (this.operations.has(id)) throw new ChatError("SESSION_BUSY", 409);
    if (s.persistent) {
      const m = await this.storage();
      await m.sessions.rename(m.principal, id, title);
    } else this.local.set(id, { ...s, title: title.trim(), updatedAt: new Date().toISOString() });
  }

  async deleteSession(id: string) {
    const s = await this.findSession(id);
    if (this.operations.has(id)) throw new ChatError("SESSION_BUSY", 409);
    await this.runtimes.get(id)?.reset();
    if (s.persistent) {
      const m = await this.storage();
      await m.sessions.delete(m.principal, id);
    }
    this.local.delete(id);
    this.runtimes.delete(id);
    this.businessStores.delete(id);
    this.volatileRequests.delete(id);
    this.localImages.delete(id);
  }

  async image(id: string, imageId: string) {
    const s = await this.findSession(id);
    const result = s.persistent
      ? await (async () => {
          const m = await this.storage();
          return m.conversations.getImage(m.principal, id, imageId);
        })()
      : this.localImages.get(id)?.get(imageId);
    if (!result) throw new ChatError("IMAGE_NOT_FOUND", 404);
    return result;
  }

  private async runtime(id: string) {
    let runtime = this.runtimes.get(id);
    if (runtime) return runtime;
    if (this.runtimes.size >= 256) throw new ChatError("TOO_MANY_SESSIONS", 429);
    const factory = await this.options.factory;
    const trace = createSessionTraceBridge(id, (event) => this.options.trace?.(event));
    const saved = !this.local.has(id) ? await this.storage() : undefined;
    const results = await this.resultStore(id);
    runtime = factory.createSession(id, {
      results,
      ...(saved
        ? { checkpointStore: new PgWorkflowCheckpointStore(saved.db, saved.principal.userId, id) }
        : {}),
      planningContext: () => {
        const op = this.operations.get(id);
        return {
          requestId: op?.agendaContext.requestId ?? "read",
          input: op?.agendaContext.input ?? "",
          referenceAt: op?.agendaContext.referenceAt ?? this.agendaContext(id).referenceAt,
          timeZone: op?.agendaContext.timeZone ?? this.currentTimeZone,
          ...(op?.taskId ? { taskId: op.taskId } : {}),
        };
      },
      preferences: async () => {
        if (!saved) return [];
        const page = await saved.profiles.list(saved.principal, { limit: 100 });
        if (page.nextCursor)
          throw new ToolExecutionError(
            "MEAL_PREFERENCE_LIMIT",
            "有效偏好过多，请先整理；没有忽略超额限制后继续查询。",
          );
        return page.items
          .filter((p) => p.category === "food")
          .map((p) => ({ text: p.text, source: `profile:${p.id}:v${p.version}` }));
      },
      onBusinessResult: (resultId) =>
        this.operations.get(id)?.emit({ type: "artifact", kind: "business", resultId }),
      onRemoteCall: (name, args) => {
        const op = this.operations.get(id);
        if (op) {
          op.metrics.mcpAttempts++;
          const key = canonicalHash({ name, args });
          if (op.remoteCalls.has(key)) op.metrics.duplicateMcpCalls++;
          op.remoteCalls.add(key);
        }
      },
      agendaService: () => this.agenda(),
      listPreferences: async (cursor) => {
        const m = await this.storage();
        return m.profiles.list(m.principal, { limit: 50, cursor });
      },
      history: async (query) => {
        const op = this.operations.get(id);
        if (!op?.historyAllowed)
          throw new ToolExecutionError(
            "HISTORY_INTENT_REQUIRED",
            "只有当前用户明确要求回忆旧对话时才能读取。",
          );
        const terms = query ? tokenizeMemoryQuery(query) : [];
        const hits = query
          ? op.history.filter((h) => keywordMatches(h.content, terms).length > 0)
          : op.history;
        return {
          references: hits.map((h) => ({
            sessionId: h.sessionId,
            messageId: h.messageId,
            createdAt: h.createdAt,
          })),
          truncated: op.historyTruncated,
        };
      },
      healthRepository: async () => (await this.storage()).health,
      agendaContext: () => this.operations.get(id)?.agendaContext ?? this.agendaContext(id),
      deferredApproval: async (request) => {
        const op = this.operations.get(id);
        if (!op || request.signal.aborted)
          throw new ToolExecutionError("ACTION_CANCELLED", "操作已取消。");
        if (op.routing?.answerOnly || op.routing?.blockedTools.includes(request.toolName))
          throw new ToolExecutionError(
            "ROUTING_ACTION_NOT_REQUESTED",
            "这项保存操作不在当前请求中，请明确说明需要保存什么。",
          );
        if (this.local.has(id))
          throw new ToolExecutionError(
            "AGENDA_REQUIRES_SAVED_SESSION",
            "请在保存会话中添加计划或备忘录。",
          );
        try {
          const service = await this.agenda();
          const draft = await service.createDraft(
            request.toolName,
            JSON.parse(request.argumentsJson),
            op.agendaContext,
          );
          if (request.signal.aborted) {
            await service.changeAction(draft.id, draft.version);
            throw new ToolExecutionError("ACTION_CANCELLED", "操作已取消。");
          }
          op.emit({ type: "artifact", kind: "action", actionId: draft.id });
          return { actionId: draft.id, version: draft.version };
        } catch (error) {
          if (error instanceof AgendaError)
            throw new ToolExecutionError(error.code, "请核对日期、字段和存储状态。");
          throw error;
        }
      },
      onAgentEvent: (event) => {
        trace.agent(event);
        const op = this.operations.get(id);
        if (
          (event.type === "tool_write_state" && event.state === "unknown") ||
          (event.type === "tool_finished" && event.errorCode === "TOOL_WRITE_OUTCOME_UNKNOWN")
        )
          op?.emit({ type: "write_verification_required" });
        if (op && event.type === "model_requested") op.metrics.modelCalls++;
        if (op && event.type === "tool_started") {
          op.metrics.toolCalls++;
          if (event.toolName === "searchTools") op.metrics.searchCalls++;
        }
        if (event.type === "tool_started")
          this.operations.get(id)?.emit({ type: "status", text: "正在查询和处理相关资料…" });
      },
      onSessionEvent: (event) => {
        trace.session(event);
        const op = this.operations.get(id);
        if (
          (event.type === "workflow_policy" &&
            event.event.type === "tool_write_state" &&
            event.event.state === "unknown") ||
          (event.type === "workflow_tool_finished" &&
            event.errorCode === "TOOL_WRITE_OUTCOME_UNKNOWN")
        )
          op?.emit({ type: "write_verification_required" });
        if (op && "taskId" in event && event.taskId) op.taskId = event.taskId;
        if (op && event.type === "workflow_llm_started") op.metrics.modelCalls++;
        if (op && event.type === "workflow_tool_started") op.metrics.toolCalls++;
        if (event.type === "workflow_tool_started")
          this.operations.get(id)?.emit({ type: "status", text: "正在完成这一步…" });
      },
      approvalHandler: async (request) => {
        const op = this.operations.get(id);
        if (!op || request.signal.aborted || op.controller.signal.aborted) return false;
        const approvalId = randomUUID();
        return new Promise<boolean>((resolve) => {
          const finish = (approved: boolean) => {
            request.signal.removeEventListener("abort", abort);
            op.approvals.delete(approvalId);
            resolve(approved && !request.signal.aborted && !op.controller.signal.aborted);
          };
          const abort = () => finish(false);
          op.approvals.set(approvalId, { resolve: finish });
          request.signal.addEventListener("abort", abort, { once: true });
          op.emit({
            type: "approval",
            id: approvalId,
            toolName: request.toolName,
            description: factory.describeTool(request.toolName),
            argumentsJson: request.argumentsJson,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        });
      },
    });
    this.runtimes.set(id, runtime);
    return runtime;
  }

  async chat(
    id: string,
    input: {
      input: string;
      requestId: string;
      images?: ImageUpload[];
      recallHistory?: boolean;
      workflowMode?: "pause" | "resume";
      workflowTask?: { runId: string; revision: number };
      workflowSelection?: import("../domains/travel/types.ts").RouteSelection;
      formSubmission?: import("../domains/task-form.ts").FormSubmission;
    },
    emit: (event: ChatEvent) => void,
    signal?: AbortSignal,
  ) {
    if (this.closing) throw new ChatError("SERVER_CLOSING", 503);
    if (typeof input.input !== "string" || !input.input.trim() || input.input.length > 16_000)
      throw new ChatError("INVALID_INPUT");
    assertIdentity(input.requestId, "REQUEST_ID");
    const decodedImages = decodeImageUploads(input.images);
    const images = decodedImages.map((x) => x.image);
    let storedLocalImages = false;
    const imageIdentity = JSON.stringify(
      decodedImages.map((x) => ({ ...x.image, sha256: x.sha256 })),
    );
    if (
      images.length &&
      (input.formSubmission || input.workflowSelection || input.workflowTask || input.workflowMode)
    )
      throw new ChatError("IMAGE_WORKFLOW_UNSUPPORTED");
    // Reserve before awaits so two requests cannot race session setup.
    if (this.operations.has(id)) throw new ChatError("SESSION_BUSY", 409);
    const controller = new AbortController();
    const started = Date.now();
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const op: Operation = {
      metrics: {
        modelCalls: 0,
        routerModelCalls: 0,
        searchCalls: 0,
        toolCalls: 0,
        mcpAttempts: 0,
        elapsedMs: 0,
        firstFeedbackMs: null,
        historyQueries: 0,
        duplicateMcpCalls: 0,
      },
      controller,
      emit: (event) => {
        if (
          op.metrics.firstFeedbackMs === null &&
          (event.type === "artifact" || event.type === "approval")
        )
          op.metrics.firstFeedbackMs = Date.now() - started;
        emit(event);
      },
      approvals: new Map(),
      done,
      agendaContext: this.agendaContext(id, input.requestId, input.input),
      historyAllowed: input.recallHistory === true,
      history: [],
      historyTruncated: false,
      remoteCalls: new Set(),
    };
    this.operations.set(id, op);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      const session = await this.findSession(id);
      // Completed request IDs must not spend another classifier call or replay control.
      if (session.persistent) {
        const m = await this.storage(),
          old = await m.conversations.getTurn(m.principal, id, input.requestId);
        if (old && (old.input !== input.input || old.source !== "agent"))
          throw new ChatError("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT", 409);
        if (old) {
          const turn = (
            await m.conversations.startTurn(m.principal, id, {
              requestId: input.requestId,
              input: input.input,
              source: "agent",
              images: input.images,
            })
          ).turn;
          emit({
            type: "done",
            status: turn.status,
            text:
              turn.output ??
              (turn.status === "cancelled" ? "已停止本次回复。" : UNCONFIRMED_ACTION_REPLY),
            metrics: { ...op.metrics, elapsedMs: Date.now() - started },
          });
          return;
        }
      } else {
        const old = this.volatileRequests.get(id)?.get(input.requestId);
        if (old) {
          if (old.input !== input.input || (old.imageIdentity ?? "[]") !== imageIdentity)
            throw new ChatError("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT", 409);
          emit({
            type: "done",
            status: old.status,
            text: old.text,
            metrics: { ...op.metrics, elapsedMs: Date.now() - started },
          });
          return;
        }
      }
      if (!session.persistent && op.historyAllowed)
        throw new ChatError("RECALL_REQUIRES_SAVED_SESSION");
      if (!session.persistent && images.length) {
        const stored = this.localImages.get(id) ?? new Map<string, DecodedImage>();
        const totalBytes = [...this.localImages.values()]
          .flatMap((x) => [...x.values()])
          .reduce((sum, x) => sum + x.data.length, 0);
        if (
          totalBytes + decodedImages.reduce((sum, x) => sum + x.data.length, 0) >
          64 * 1024 * 1024
        )
          throw new ChatError("IMAGE_SESSION_LIMIT", 429);
        if (stored.size + images.length > 96) throw new ChatError("IMAGE_SESSION_LIMIT", 429);
        if (images.some((x) => stored.has(x.id))) throw new ChatError("IMAGE_ID_CONFLICT", 409);
        for (const x of decodedImages) stored.set(x.image.id, x);
        this.localImages.set(id, stored);
        storedLocalImages = true;
      }
      const resolvedImages = new Map<string, string>();
      const resolveImage: ImageResolver = async (image, imageSignal) => {
        imageSignal?.throwIfAborted();
        let dataUrl = resolvedImages.get(image.id);
        if (!dataUrl) {
          const stored = await this.image(id, image.id);
          if (stored.image.mimeType !== image.mimeType) throw new ChatError("IMAGE_NOT_FOUND", 404);
          dataUrl = `data:${image.mimeType};base64,${stored.data.toString("base64")}`;
          resolvedImages.set(image.id, dataUrl);
        }
        imageSignal?.throwIfAborted();
        return dataUrl;
      };
      const runtime = await this.runtime(id);
      const hasWaiting = await runtime.hasWaitingWorkflow();
      let workflowTask = input.workflowTask;
      let inputResultId: string | undefined;
      const tasks = await runtime.tasks(true);
      const submittedId = input.formSubmission?.resultId ?? input.workflowSelection?.resultId;
      if (submittedId && !workflowTask) {
        const task = tasks.find(
          (t) =>
            ("formResultId" in t && t.formResultId === submittedId) ||
            t.choiceResultId === submittedId,
        );
        if (task) workflowTask = { runId: task.runId, revision: task.revision };
        else {
          const store = await this.resultStore(id),
            r = await store.get(submittedId),
            latest = await store.latest(["place_choices", "route"]);
          if (
            input.formSubmission ||
            tasks.length ||
            r.kind !== "place_choices" ||
            latest?.id !== r.id
          )
            throw new ChatError("INPUT_SELECTION_STALE", 409);
          inputResultId = r.id;
        }
      }
      const factory = await this.options.factory;
      const capabilities = [
        "llm",
        ...(session.persistent ? ["database"] : []),
        ...(factory.routingTools.findRecipes ? ["howtocook"] : []),
        ...(factory.routingTools.searchRecipes ? ["demo-recipes"] : []),
        ...(factory.routingTools.planRoute ? ["amap"] : []),
        ...(factory.routingTools.searchNutrition ? ["usda"] : []),
      ];
      const store = await this.resultStore(id);
      const dependent = needsConversationContext(input.input);
      const referenceKinds: import("../domains/results.ts").BusinessData["kind"][] =
        /菜单|换菜|周[一二三四五六日].{0,6}(?:餐|饭)/u.test(input.input)
          ? ["menu"]
          : /菜谱|这道菜/u.test(input.input)
            ? ["recipes"]
            : /路线|起点|终点|出发地|地铁|公交|附近|周边|那边|那里/u.test(input.input)
              ? ["route", "place_choices"]
              : /历史|回忆|来源卡/u.test(input.input)
                ? ["history_sources"]
                : [];
      let reference =
        referenceKinds.length &&
        (/刚才|上条|已有|已生成|选中|这道菜|这条路线|刷新|换菜/u.test(input.input) || dependent)
          ? await store.latest(referenceKinds)
          : undefined;
      // This is current-session continuity, not an implicit M4 cross-session recall.
      const savedMemory = dependent && session.persistent ? await this.storage() : undefined;
      const completedRequests = new Set(
        [...(this.volatileRequests.get(id)?.entries() ?? [])]
          .filter(([, r]) => r.status === "completed")
          .map(([ref]) => ref),
      );
      const [completed, businessReferences, canonical, committedRoute] = await Promise.all([
        savedMemory
          ? savedMemory.conversations.getCompletedHistory(savedMemory.principal, id, 16)
          : undefined,
        dependent ? store.recentReferences(completedRequests) : [],
        dependent
          ? savedMemory
            ? savedMemory.contextStore
                .loadCurrent(savedMemory.principal, id)
                .then((s) => s?.messages ?? [])
            : runtime.getAgentContextMessages()
          : [],
        dependent ? store.latestCompleted(["route"], completedRequests) : undefined,
      ]);
      const references = [
        ...businessReferences,
        ...toolResultReferences(canonical, factory.contextReadToolNames),
      ].slice(0, 6);
      const selectedReference = selectConversationResult(input.input, references);
      if (dependent && reference?.kind === "route") reference = committedRoute;
      const conversation = dependent
        ? projectConversationContext({
            ...(references.length ? { results: references } : {}),
            recentUserInputs: completed
              ? completed
                  .filter((m) => m.role === "user")
                  .slice(-4)
                  .map((m) => m.content)
              : runtime.getRecentUserInputs(),
            recentMessages: recentConversationMessages(completed ?? canonical),
            ...(committedRoute?.data.kind === "route"
              ? {
                  route: {
                    ref: committedRoute.id,
                    origin: committedRoute.data.origin,
                    destination: committedRoute.data.destination,
                  },
                }
              : {}),
          })
        : undefined;
      const routingTasks = await Promise.all(
        tasks
          .flatMap((t) => (t.routing ? [{ ...t.routing, paused: t.paused }] : []))
          .map(async (task) => {
            if (task.choiceResult && !task.candidates?.length && input.input.length <= 60) {
              const choice = (await store.get(task.choiceResult)).data;
              if (choice.kind === "place_choices")
                task.candidates = [...choice.origins, ...choice.destinations].map((p) => p.name);
            }
            return task;
          }),
      );
      op.emit({ type: "status", text: "正在理解您的需求…" });
      const routing: RoutingDecision = images.length
        ? {
            version: 2,
            intents: [],
            decision: "agent_tools",
            relation: "new",
            candidateTools: [],
            blockedTools: ["startWorkflow"],
            missingFields: [],
            slots: {},
            reason: "agent_fallback",
            answerOnly: false,
            routerModelCalls: 0,
            routingSource: "fallback",
            semanticStatus: "not_needed",
            elapsedMs: 0,
            ...(conversation ? { conversation } : {}),
          }
        : await factory.route(
            {
              input: input.input,
              referenceAt: op.agendaContext.referenceAt,
              timeZone: op.agendaContext.timeZone,
              sessionMode: session.persistent ? "saved" : "temporary",
              capabilities,
              availableTools: Object.keys(factory.routingTools),
              tasks: routingTasks,
              recallHistory: input.recallHistory === true,
              ...(conversation ? { conversation } : {}),
              ...(reference || selectedReference
                ? {
                    results: selectedReference
                      ? [selectedReference]
                      : [{ ref: reference!.id, kind: reference!.kind }],
                    selectedResult: selectedReference?.ref ?? reference!.id,
                  }
                : {}),
              ...(workflowTask
                ? { explicitTask: { ref: workflowTask.runId, revision: workflowTask.revision } }
                : {}),
            },
            controller.signal,
          );
      op.metrics.routerModelCalls = routing.routerModelCalls;
      op.metrics.modelCalls += routing.routerModelCalls;
      if (!workflowTask && routing.task && routing.decision === "resume_workflow")
        workflowTask = { runId: routing.task.ref, revision: routing.task.revision };
      if (
        !images.length &&
        !workflowTask &&
        input.workflowMode !== "pause" &&
        isTripContinuation(input.input)
      ) {
        if (!tasks.length && !inputResultId && !explicitRoute(input.input)) {
          const store = await this.resultStore(id),
            pending = await store.latest(["place_choices", "route"]);
          // Older direct-Agent cards had no checkpoint. Adopt only the newest unresolved result.
          if (pending?.kind === "place_choices") inputResultId = pending.id;
        }
      }
      if (inputResultId) {
        routing.reply = undefined;
        routing.answerOnly = false;
        routing.decision = "resume_workflow";
        routing.workflowId = "task-input";
      }
      // Keep stable labels in the router; resolve only approved local tool names at this boundary.
      routing.candidateTools = routing.candidateTools.map((n) => factory.routingTools[n] ?? n);
      routing.blockedTools = routing.blockedTools.map((n) => factory.routingTools[n] ?? n);
      op.routing = routing;
      op.historyAllowed =
        !isLocalTravelRecall(input.input, routing.conversation) &&
        (input.recallHistory === true || routing.historyMode !== undefined);
      if (!session.persistent && op.historyAllowed)
        throw new ChatError("RECALL_REQUIRES_SAVED_SESSION");
      try {
        this.options.trace?.({
          type: "routing_decided",
          sessionId: id,
          decision: routing.decision,
          reasonCode: routing.reason,
          routingIntent: routing.intents[0] ?? "unresolved",
          routeVersion: routing.version,
          routingMs: Math.ceil(routing.elapsedMs),
          intentCount: routing.intents.length,
          routerModelCalls: routing.routerModelCalls,
          routingSource: routing.routingSource,
          semanticStatus: routing.semanticStatus,
        });
      } catch {
        /* Trace must not affect execution. */
      }
      const bypass =
        Boolean(images.length) || (hasWaiting && input.workflowMode !== "resume" && !workflowTask);
      if (input.workflowMode === "pause")
        for (const task of await runtime.tasks())
          if (!task.needsVerification) await runtime.manageTask(task.runId, task.revision, "pause");
      const final = (event: Extract<ChatEvent, { type: "done" }>) => {
        op.metrics.firstFeedbackMs ??= Date.now() - started;
        op.metrics.elapsedMs = Date.now() - started;
        emit({ ...event, metrics: { ...op.metrics } });
      };
      op.emit({ type: "status", text: op.historyAllowed ? "正在查找你之前的对话…" : "正在思考…" });
      if (session.persistent) {
        const m = await this.storage();
        const result = await m
          .conversation(runtime)
          .answer(m.principal, id, input.requestId, input.input, {
            signal: controller.signal,
            routing,
            images: input.images,
            resolveImage,
            recallHistory: op.historyAllowed,
            recallMode: routing.historyMode,
            onHistory: async (hits, truncated) => {
              op.history = hits;
              op.historyTruncated = truncated;
              op.metrics.historyQueries++;
              if (controller.signal.aborted) return;
              const r = await (
                await this.resultStore(id)
              ).put(
                {
                  kind: "history_sources",
                  title: "本次回忆的对话来源",
                  references: hits.map((h) => ({
                    sessionId: h.sessionId,
                    messageId: h.messageId,
                    createdAt: h.createdAt,
                  })),
                  truncated,
                  missing: hits.length ? [] : ["没有找到匹配的已保存对话"],
                },
                input.requestId,
              );
              if (!controller.signal.aborted)
                op.emit({ type: "artifact", kind: "business", resultId: r.id });
            },
            timeContext: {
              referenceAt: op.agendaContext.referenceAt,
              timeZone: op.agendaContext.timeZone,
            },
            bypassWaitingWorkflow: bypass,
            ...(workflowTask ? { workflowTask } : {}),
            ...(input.workflowSelection ? { workflowSelection: input.workflowSelection } : {}),
            ...(inputResultId ? { inputResultId } : {}),
            ...(input.formSubmission ? { formSubmission: input.formSubmission } : {}),
          });
        final({
          type: "done",
          status: result.turn.status,
          text:
            result.turn.output ??
            (result.turn.status === "cancelled" ? "已停止本次回复。" : UNCONFIRMED_ACTION_REPLY),
        });
      } else {
        let requests = this.volatileRequests.get(id);
        if (!requests) {
          requests = new Map();
          this.volatileRequests.set(id, requests);
        }
        const old = requests.get(input.requestId);
        if (old) {
          if (old.input !== input.input)
            throw new ChatError("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT", 409);
          final({ type: "done", status: old.status, text: old.text });
          return;
        }
        if (requests.size >= 512) throw new ChatError("SESSION_LIMIT_REACHED", 429);
        // Reserve the ID before execution; a thrown or uncertain write must not be replayed.
        const record = {
          input: input.input,
          images,
          imageIdentity,
          createdAt: new Date().toISOString(),
          status: "failed",
          text: UNCONFIRMED_ACTION_REPLY,
        };
        requests.set(input.requestId, record);
        const result = await runtime.handle(input.input, {
          signal: controller.signal,
          routing,
          images,
          resolveImage,
          timeContext: {
            referenceAt: op.agendaContext.referenceAt,
            timeZone: op.agendaContext.timeZone,
          },
          bypassWaitingWorkflow: bypass,
          ...(workflowTask ? { workflowTask } : {}),
          ...(input.workflowSelection ? { workflowSelection: input.workflowSelection } : {}),
          ...(inputResultId ? { inputResultId } : {}),
          ...(input.formSubmission ? { formSubmission: input.formSubmission } : {}),
        });
        record.status = result.status;
        record.text = result.text;
        session.updatedAt = new Date().toISOString();
        final({ type: "done", status: result.status, text: result.text });
      }
    } catch (error) {
      if (error instanceof RunCancelledError && controller.signal.aborted) {
        emit({
          type: "done",
          status: "cancelled",
          text: "已停止本次回复。",
          metrics: { ...op.metrics, elapsedMs: Date.now() - started },
        });
        return;
      }
      throw error;
    } finally {
      if (storedLocalImages && !this.volatileRequests.get(id)?.has(input.requestId))
        for (const image of images) this.localImages.get(id)?.delete(image.id);
      signal?.removeEventListener("abort", abort);
      for (const approval of [...op.approvals.values()]) approval.resolve(false);
      this.operations.delete(id);
      finish();
    }
  }

  async cancel(id: string) {
    const op = this.operations.get(id);
    op?.controller.abort();
    await op?.done;
  }
  approve(id: string, approvalId: string, approved: boolean) {
    const approval = this.operations.get(id)?.approvals.get(approvalId);
    if (!approval) throw new ChatError("APPROVAL_EXPIRED", 409);
    approval.resolve(approved === true);
  }

  async profiles(cursor?: string) {
    const m = await this.storage();
    return m.profiles.list(m.principal, { limit: 50, cursor, includeExpired: true });
  }
  async saveProfile(input: PutProfileFact) {
    const m = await this.storage();
    // The browser cannot invent a message source or impersonate another user.
    return m.profiles.put(m.principal, { ...input, source: { kind: "user_direct" } });
  }
  async forgetProfile(key: ProfileFactKey, version: number) {
    const m = await this.storage();
    return m.profiles.forget(m.principal, key, version);
  }
  async exportData() {
    const m = await this.storage();
    return m.exporter.exportMyData(m.principal);
  }

  private agendaContext(sessionId: string, requestId = "read", input = ""): AgendaContext {
    return {
      sessionId,
      requestId,
      input,
      referenceAt: (this.options.clock?.() ?? new Date()).toISOString(),
      timeZone: validTimeZone(this.options.timeZone ?? "Asia/Shanghai"),
    };
  }
  private async agenda() {
    return (await this.storage()).agenda;
  }
  async agendaActions(sessionId: string) {
    await this.findSession(sessionId);
    return {
      items: this.local.has(sessionId) ? [] : await (await this.agenda()).listActions(sessionId),
      waitingWorkflow: await (await this.runtime(sessionId)).hasWaitingWorkflow(),
    };
  }
  async agendaAction(id: string) {
    return (await this.agenda()).getAction(id);
  }
  private async resultStore(sessionId: string) {
    let store = this.businessStores.get(sessionId);
    if (store) return store;
    const s = await this.findSession(sessionId),
      m = s.persistent ? await this.storage() : undefined;
    store = new BusinessResultStore(
      sessionId,
      m ? { db: m.db, owner: m.principal.userId } : undefined,
    );
    this.businessStores.set(sessionId, store);
    return store;
  }
  async businessResults(sessionId: string) {
    const rows = await (await this.resultStore(sessionId)).list(),
      latest = rows.filter((r) => r.kind === "route").at(-1);
    // A repair during the same turn replaces the visible menu. Historical references remain readable.
    const menus = new Map(rows.filter((r) => r.kind === "menu").map((r) => [r.requestId, r.id]));
    return {
      activeRequestId: this.operations.get(sessionId)?.agendaContext.requestId ?? null,
      items: rows
        .filter((r) => r.kind !== "menu" || menus.get(r.requestId) === r.id)
        .map(({ data, ...r }) => ({
          ...r,
          data: resultSummary(data),
          stale: r.kind === "route" && latest?.requestId !== r.requestId,
        })),
      tasks: await (await this.runtime(sessionId)).tasks(),
    };
  }
  async businessResult(sessionId: string, id: string) {
    const result = await (await this.resultStore(sessionId)).get(id);
    return {
      ...result,
      ...(result.data.kind === "history_sources"
        ? {
            historySources: await readHistorySources(
              (await this.storage()).db,
              (await this.storage()).principal.userId,
              result.data.references,
            ),
          }
        : {}),
      ...(result.data.kind === "health_trend"
        ? { healthTrend: await (await this.storage()).health.trend(result.data.query) }
        : {}),
    };
  }
  async taskControl(
    sessionId: string,
    runId: string,
    revision: number,
    action: "pause" | "cancel",
  ) {
    await this.findSession(sessionId);
    if (this.operations.has(sessionId)) throw new ChatError("SESSION_BUSY", 409);
    return { tasks: await (await this.runtime(sessionId)).manageTask(runId, revision, action) };
  }
  async saveBusinessResult(
    sessionId: string,
    id: string,
    input: {
      target: "note" | "calendar";
      requestId: string;
      dateExpression?: string;
      time?: string;
      alternative?: number;
      reminderMinutesBefore?: number | null;
    },
  ) {
    if (this.operations.has(sessionId)) throw new ChatError("SESSION_BUSY", 409);
    const r = await this.businessResult(sessionId, id),
      d = r.data;
    if (input.target !== "note" && input.target !== "calendar")
      throw new ChatError("INVALID_REQUEST");
    if (
      input.reminderMinutesBefore !== undefined &&
      (input.target !== "calendar" ||
        (input.reminderMinutesBefore !== null &&
          (!Number.isInteger(input.reminderMinutesBefore) ||
            input.reminderMinutesBefore < 0 ||
            input.reminderMinutesBefore > 10080)))
    )
      throw new ChatError("INVALID_REMINDER_OFFSET");
    const constraints =
      d.kind === "recipes" || d.kind === "menu"
        ? `用餐人数：${d.constraints.peopleCount}；过敏原：${d.constraints.allergies.join("、") || "未提供"}；忌口：${d.constraints.avoidItems.join("、") || "未提供"}${d.constraints.preferences?.length ? "；制作要求：" + d.constraints.preferences.join("、") : ""}\n仍需核对食材。\n`
        : "";
    if (
      (d.kind === "recipes" && !d.recipes.length) ||
      (d.kind === "menu" && !d.days.some((day) => day.meals.some((meal) => meal.recipes.length)))
    )
      throw new ChatError("BUSINESS_SAVE_UNSUPPORTED");
    let body = `${constraints}来源结果：${r.id}\n`;
    if (d.kind === "recipes")
      body += d.recipes
        .map(
          (x) =>
            `${x.name}（HowToCook，ID：${x.id ?? "未提供"}；份量：${x.servings ?? "未提供"}）\n食材：${x.ingredients.map((i) => i.name + (i.quantity ? ` ${i.quantity}` : "")).join("、")}\n做法：\n${x.steps.join("\n")}`,
        )
        .join("\n\n");
    else if (d.kind === "menu")
      body +=
        d.days
          .map(
            (day) =>
              `${day.day}：${day.meals.map((m) => m.recipes.map((x) => `${x.name} [${x.id ?? "无ID"}]`).join("、")).join(" / ")}`,
          )
          .join("\n") +
        `\n购物清单：${d.shoppingList.join("、")}\n来源：HowToCook；完整做法保留在原消息结果卡。`;
    else if (d.kind === "route") {
      const index = input.alternative ?? 0;
      if (!Number.isInteger(index) || index < 0 || !d.alternatives[index])
        throw new ChatError("INVALID_REQUEST");
      const alt = d.alternatives[index]!;
      body += `${d.title}（${d.mode}）\n${d.departure ? `计划出发：${d.departure.date ?? "日期待定"} ${d.departure.time ?? "时刻待定"}（${d.departure.timeZone}）；所选时刻班次尚待核实。\n` : ""}距离：${alt.distanceMeters ?? "未知"}米；耗时：${alt.durationSeconds ?? "未知"}秒；步行：${alt.walkingMeters ?? "未知"}米；换乘：${alt.transfers ?? "未知"}\n${alt.instructions.join("\n")}\n${d.mapUrl}\n来源：Amap，查询于${r.createdAt}；出发前请重新核实。`;
    } else throw new ChatError("BUSINESS_SAVE_UNSUPPORTED");
    if (body.length > (input.target === "note" ? 8000 : 4000))
      throw new ChatError("BUSINESS_SAVE_TOO_LARGE");
    if (d.kind === "route") {
      const latest = await (await this.resultStore(sessionId)).latest(["route"]);
      if (latest && latest.requestId !== r.requestId && latest.id !== r.id)
        throw new ChatError("BUSINESS_RESULT_STALE", 409);
    }
    if (
      input.target === "calendar" &&
      (typeof input.dateExpression !== "string" || !input.dateExpression.trim())
    )
      throw new ChatError("INVALID_REQUEST");
    return this.proposeAgendaAction(
      sessionId,
      input.target === "note" ? "createNote" : "createCalendarEvent",
      input.target === "note"
        ? { title: d.title, content: body, kind: "memo" }
        : {
            title: d.title,
            dateExpression: input.dateExpression,
            ...(input.time ? { time: input.time } : {}),
            ...(input.reminderMinutesBefore !== undefined
              ? { reminderMinutesBefore: input.reminderMinutesBefore }
              : {}),
            ...(d.kind === "route" && d.departure ? { timeZone: d.departure.timeZone } : {}),
            description: body,
            ...(d.kind === "route" ? { location: d.destination.name } : {}),
          },
      r.requestId,
      input.requestId,
    );
  }
  async editAgendaAction(id: string, version: number, changes: Record<string, unknown>) {
    return (await this.agenda()).changeAction(id, version, changes);
  }
  async cancelAgendaAction(id: string, version: number) {
    return (await this.agenda()).changeAction(id, version);
  }
  async proposeAgendaAction(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    requestId: string,
    actionAttemptId?: string,
  ) {
    const s = await this.findSession(sessionId);
    if (!s.persistent) throw new AgendaError("AGENDA_REQUIRES_SAVED_SESSION");
    const context = this.agendaContext(
      sessionId,
      requestId,
      Object.values(args)
        .filter((v) => typeof v === "string")
        .join("\n"),
    );
    if (actionAttemptId !== undefined) context.actionAttemptId = actionAttemptId;
    if (name.endsWith("Preference")) context.preferenceIntent = true;
    return (await this.agenda()).createDraft(name, args, context);
  }
  async confirmAgendaAction(id: string, version: number) {
    const service = await this.agenda();
    const a = await service.getAction(id);
    if (a.version !== version) throw new AgendaError("ACTION_VERSION_CONFLICT", 409);
    if (a.status === "completed") return a;
    if (a.status !== "pending") throw new AgendaError("ACTION_NOT_PENDING", 409);
    const registry = new ToolRegistry();
    for (const t of createAgendaTools(
      async () => service,
      () => this.agendaContext(a.sessionId ?? "deleted"),
    ))
      registry.register(t);
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine(AGENDA_POLICY_RULES),
      approvalHandler: async (request) =>
        request.toolName === a.toolName &&
        canonicalHash(JSON.parse(request.argumentsJson)) === canonicalHash(a.args),
    });
    const outcome = JSON.parse(
      (
        await executor.execute(
          {
            id: `action_${id}_${version}`,
            name: a.toolName,
            argumentsJson: JSON.stringify(a.args),
          },
          { actionId: id, actionVersion: version },
        )
      ).content,
    ) as { ok: boolean; error?: { code: string } };
    if (!outcome.ok) throw new AgendaError(outcome.error?.code ?? "ACTION_RESULT_UNCONFIRMED", 409);
    return service.getAction(id);
  }
  async calendar(from: string, to: string, cursor?: string) {
    const events = await (await this.agenda()).listEvents(from, to, cursor);
    return {
      ...events,
      holidays: holidayCalendar(from, to),
      timeZone: this.options.timeZone ?? "Asia/Shanghai",
      remindersAvailable: true,
    };
  }
  async healthRecords(query: HealthListQuery, trend = false) {
    const repo = (await this.storage()).health;
    if (trend) {
      if (!query.metric) throw new AgendaError("INVALID_HEALTH_METRIC");
      return repo.trend({ ...query, metric: query.metric });
    }
    return repo.list(query);
  }
  async agendaResource(
    kind: "event" | "note" | "health" | "preference",
    id: string,
    occurrenceDate?: string,
  ) {
    return (await this.agenda()).getResource(kind, id, occurrenceDate);
  }
  async reminders() {
    const m = await this.storage();
    return new ReminderService(m.db, m.principal.userId, this.options.clock);
  }
  async reminderStatus() {
    const service = await this.reminders();
    return {
      ...(await service.status()),
      devices: await service.devices(),
      pushPublicKey: this.options.pushPublicKey ?? null,
    };
  }
  async notes(query?: string, cursor?: string) {
    return (await this.agenda()).searchNotes(query, cursor);
  }
  get currentTimeZone() {
    return validTimeZone(this.options.timeZone ?? "Asia/Shanghai");
  }

  async close() {
    this.closing = true;
    const active = [...this.operations.values()];
    for (const op of active) op.controller.abort();
    await Promise.allSettled(active.map((op) => op.done));
    if (!this.options.sharedFactory)
      await (await this.options.factory.catch(() => undefined))?.close();
    await (await this.memory?.catch(() => undefined))?.close();
    this.localImages.clear();
  }
}
