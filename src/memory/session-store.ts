import { randomUUID } from "node:crypto";
import type { AgentMessage } from "../agent/types.ts";
import type { AgentRunResult } from "../agent/runtime.ts";
import type { ContextState } from "../agent/context-state.ts";
import type { AgentRunStatus } from "../agent/trace.ts";
import type { JsonValue } from "./json.ts";

export interface ConversationInteraction {
  readonly eventId: string;
  readonly input: string;
  readonly source: "agent" | "workflow" | "session";
  readonly status: AgentRunStatus | "waiting_for_input" | "failed";
  readonly text: string;
  readonly taskId?: string;
  readonly workflowId?: string;
  readonly runId?: string;
  readonly revision?: number;
  readonly facts?: Readonly<Record<string, JsonValue>>;
}
export interface AgentContextCache {
  messages: AgentMessage[];
  contextState: ContextState;
  activeToolNames?: string[];
}

/** 对话事件、原始 Agent 记录、Agent 上下文缓存独立保存；不保存 Workflow 业务状态。 */
export interface SessionMemoryStore {
  append(
    sessionId: string,
    entry: Omit<ConversationInteraction, "eventId">,
  ): ConversationInteraction;
  list(sessionId: string): ConversationInteraction[];
  appendAgentRun(sessionId: string, result: AgentRunResult): void;
  listAgentRuns(sessionId: string): AgentRunResult[];
  saveAgentContext(sessionId: string, cache: AgentContextCache): void;
  loadAgentContext(sessionId: string): AgentContextCache | undefined;
  clear(sessionId: string): void;
}

export class InMemorySessionMemoryStore implements SessionMemoryStore {
  private readonly events = new Map<string, ConversationInteraction[]>();
  private readonly runs = new Map<string, AgentRunResult[]>();
  private readonly contexts = new Map<string, AgentContextCache>();

  constructor(private readonly options: { maxAgentRuns?: number } = {}) {
    if (
      options.maxAgentRuns !== undefined &&
      (!Number.isSafeInteger(options.maxAgentRuns) ||
        options.maxAgentRuns < 1 ||
        options.maxAgentRuns > 100)
    )
      throw new Error("INVALID_AGENT_RUN_RETENTION");
  }

  append(
    sessionId: string,
    entry: Omit<ConversationInteraction, "eventId">,
  ): ConversationInteraction {
    const event = structuredClone({ ...entry, eventId: randomUUID() });
    this.events.set(sessionId, [...(this.events.get(sessionId) ?? []), event]);
    return structuredClone(event);
  }
  list(sessionId: string): ConversationInteraction[] {
    return structuredClone(this.events.get(sessionId) ?? []);
  }
  appendAgentRun(sessionId: string, result: AgentRunResult): void {
    const previous = this.runs.get(sessionId) ?? [];
    const retained =
      this.options.maxAgentRuns === undefined
        ? previous
        : previous.slice(Math.max(0, previous.length - this.options.maxAgentRuns + 1));
    this.runs.set(sessionId, [...retained, structuredClone(result)]);
  }
  listAgentRuns(sessionId: string): AgentRunResult[] {
    return structuredClone(this.runs.get(sessionId) ?? []);
  }
  saveAgentContext(sessionId: string, cache: AgentContextCache): void {
    this.contexts.set(sessionId, structuredClone(cache));
  }
  loadAgentContext(sessionId: string): AgentContextCache | undefined {
    const cache = this.contexts.get(sessionId);
    return cache ? structuredClone(cache) : undefined;
  }
  clear(sessionId: string): void {
    this.events.delete(sessionId);
    this.runs.delete(sessionId);
    this.contexts.delete(sessionId);
  }
}
