import type { AgentMessage, ToolCall as StoredToolCall } from "../../agent/types.ts";
import type { ContextState } from "../../agent/context-state.ts";
import { assertAgentMessages } from "../../agent/messages.ts";
import { jsonClone } from "../json.ts";
export type { StoredToolCall };

/**
 * A minimal wire-compatible model of SilverLife's AgentMessage. No system roles
 * are persisted: AgentRuntime re-creates its trusted system prompt each run.
 */
export type StoredAgentMessage = Extract<AgentMessage, { role: "user" | "assistant" | "tool" }>;

/** Agent's ContextState is versioned as opaque JSON; no guessed compaction fields. */
export interface AgentContextDraft<TState = unknown> {
  readonly messages: readonly StoredAgentMessage[];
  readonly contextState: TState;
}
export interface PersistedAgentContext<TState = unknown> extends AgentContextDraft<TState> {
  readonly sessionId: string;
  readonly revision: number;
  readonly lastTurnId: string;
  readonly lastCompletedSeq: number;
  readonly updatedAt: string;
  readonly version: 1;
}

const MAX_MESSAGES = 512;
export const MAX_CONTEXT_BYTES = 512 * 1024;
const MAX_TOOL_ARGS = MAX_CONTEXT_BYTES;
const MAX_CONTENT_CHARS = MAX_CONTEXT_BYTES;

const plain = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const nonempty = (x: unknown, max: number): x is string =>
  typeof x === "string" && x.length > 0 && x.length <= max;

/** Reject structural protocol errors before they are committed to persistent memory. */
export function validateAgentMessages(raw: unknown): StoredAgentMessage[] {
  return normalizeAgentMessages(raw, MAX_MESSAGES);
}

function normalizeAgentMessages(raw: unknown, maxMessages: number): StoredAgentMessage[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > maxMessages) {
    throw new Error("CONTEXT_MESSAGES_INVALID_COUNT");
  }
  try {
    raw = jsonClone(raw);
  } catch {
    throw new Error("CONTEXT_NOT_SERIALIZABLE");
  }
  assertAgentMessages(raw);
  const result: StoredAgentMessage[] = [];
  const awaiting = new Map<string, string>();
  const allIds = new Set<string>();
  for (const item of raw) {
    if (!plain(item)) throw new Error("CONTEXT_MESSAGE_NOT_OBJECT");
    if (item.role === "user") {
      if (awaiting.size) throw new Error("CONTEXT_UNPAIRED_TOOL_CALL");
      const previous = result.at(-1);
      if (previous && (previous.role !== "assistant" || previous.toolCalls !== undefined))
        throw new Error("CONTEXT_MISSING_FINAL_ASSISTANT");
      if (!nonempty(item.content, MAX_CONTENT_CHARS)) throw new Error("CONTEXT_USER_INVALID");
      // Runtime only requires call IDs to be unique within one user Run.
      allIds.clear();
      result.push({
        role: "user",
        content: item.content,
        ...(item.images ? { images: item.images } : {}),
      });
    } else if (item.role === "assistant") {
      if (!result.length) throw new Error("CONTEXT_MUST_START_WITH_USER");
      if (awaiting.size) throw new Error("CONTEXT_UNPAIRED_TOOL_CALL");
      const calls = item.toolCalls;
      if (calls === undefined) {
        if (typeof item.content !== "string" || item.content.length > MAX_CONTENT_CHARS)
          throw new Error("CONTEXT_ASSISTANT_INVALID");
        result.push({ role: "assistant", content: item.content });
      } else {
        if (
          !Array.isArray(calls) ||
          calls.length < 1 ||
          calls.length > 32 ||
          !(
            item.content === null ||
            (typeof item.content === "string" && item.content.length <= MAX_CONTENT_CHARS)
          )
        ) {
          throw new Error("CONTEXT_TOOL_BATCH_INVALID");
        }
        const parsed: StoredToolCall[] = [];
        for (const c of calls) {
          if (
            !plain(c) ||
            !nonempty(c.id, 128) ||
            !c.id.trim() ||
            !nonempty(c.name, 128) ||
            typeof c.argumentsJson !== "string" ||
            c.argumentsJson.length > MAX_TOOL_ARGS ||
            allIds.has(c.id)
          )
            throw new Error("CONTEXT_TOOL_CALL_INVALID");
          // Malformed arguments can have a paired Executor error result; retain that history.
          allIds.add(c.id);
          awaiting.set(c.id, c.name);
          parsed.push({ id: c.id, name: c.name, argumentsJson: c.argumentsJson });
        }
        result.push({ role: "assistant", content: item.content, toolCalls: parsed });
      }
    } else if (item.role === "tool") {
      if (
        !nonempty(item.toolCallId, 128) ||
        !nonempty(item.name, 128) ||
        typeof item.content !== "string" ||
        item.content.length > MAX_CONTENT_CHARS ||
        awaiting.get(item.toolCallId) !== item.name
      ) {
        throw new Error("CONTEXT_TOOL_RESULT_UNMATCHED");
      }
      awaiting.delete(item.toolCallId);
      result.push({
        role: "tool",
        toolCallId: item.toolCallId,
        name: item.name,
        content: item.content,
      });
    } else {
      throw new Error("CONTEXT_ROLE_NOT_ALLOWED"); // prevents system-role persistence
    }
  }
  if (awaiting.size) throw new Error("CONTEXT_UNPAIRED_TOOL_CALL");
  if (
    result.at(-1)?.role !== "assistant" ||
    typeof result.at(-1)?.content !== "string" ||
    (result.at(-1) as Extract<StoredAgentMessage, { role: "assistant" }>).toolCalls !== undefined
  ) {
    throw new Error("CONTEXT_MISSING_FINAL_ASSISTANT");
  }
  return result;
}

/** Ensure a run's terminal answer and latest true user input are represented exactly. */
export function prepareAgentContext<TState>(
  messages: readonly AgentMessage[],
  contextState: TState,
  input: string,
  finalText: string,
  options: { retainRuntimeHistory?: boolean } = {},
): AgentContextDraft<TState> {
  if (!plain(contextState)) throw new Error("CONTEXT_STATE_NOT_OBJECT");
  let safeMessages: unknown;
  try {
    safeMessages = jsonClone(messages);
  } catch {
    throw new Error("CONTEXT_NOT_SERIALIZABLE");
  }
  assertAgentMessages(safeMessages);
  // Only the leading trusted prompt of a Runtime result is eligible for removal.
  const body = safeMessages[0]?.role === "system" ? safeMessages.slice(1) : safeMessages;
  // Validate every original tool pair before retaining a bounded suffix.
  const normalized = normalizeAgentMessages(
    body,
    options.retainRuntimeHistory ? Infinity : MAX_MESSAGES,
  );
  const lastUser = [...normalized].reverse().find((m) => m.role === "user");
  if (lastUser?.content !== input) throw new Error("CONTEXT_CURRENT_USER_MISMATCH");
  const last = normalized.at(-1);
  if (last?.role !== "assistant" || last.content !== finalText) {
    throw new Error("CONTEXT_FINAL_TEXT_MISMATCH");
  }
  let draft: AgentContextDraft<TState>;
  try {
    draft = { messages: normalized, contextState: jsonClone(contextState) };
  } catch {
    throw new Error("CONTEXT_NOT_SERIALIZABLE");
  }
  if (options.retainRuntimeHistory) draft = retainRuntimeHistory(draft);
  const clean = jsonRoundTrip(draft);
  // Re-validate after JSON normalization, catching malformed serialized objects.
  validateAgentMessages(clean.messages);
  if (!plain(clean.contextState)) throw new Error("CONTEXT_STATE_NOT_OBJECT");
  return clean as AgentContextDraft<TState>;
}

/** M1 remains the full transcript; M2 keeps a bounded, protocol-complete runtime cache. */
function retainRuntimeHistory<TState>(draft: AgentContextDraft<TState>): AgentContextDraft<TState> {
  const state = decodeRuntimeContextState(draft.contextState);
  // Opaque/custom state cannot be safely rebased; its strict size limits still apply.
  if (!state) return draft;
  const messages = draft.messages;
  const starts = messages.flatMap((m, i) => (m.role === "user" ? [i] : []));
  if (state.compactedTurnCount >= starts.length)
    throw new Error("CONTEXT_INVALID_COMPACTION_CURSOR");
  if (
    messages.length <= MAX_MESSAGES &&
    Buffer.byteLength(JSON.stringify(draft), "utf8") <= MAX_CONTEXT_BYTES
  )
    return draft;

  // Covered raw turns can be removed without removing their existing summary.
  const contextState = { ...draft.contextState, compactedTurnCount: 0 };
  const envelopeBytes = Buffer.byteLength(JSON.stringify({ messages: [], contextState }), "utf8");
  const costs = messages.map((m) => Buffer.byteLength(JSON.stringify(m), "utf8") + 1);
  let start = messages.length;
  let bytes = envelopeBytes;
  let count = 0;
  for (let t = starts.length - 1; t >= state.compactedTurnCount; t--) {
    const next = starts[t]!;
    const added = costs.slice(next, start).reduce((sum, cost) => sum + cost, 0);
    const addedCount = start - next;
    if (count + addedCount > MAX_MESSAGES || bytes + added - 1 > MAX_CONTEXT_BYTES) break;
    bytes += added;
    count += addedCount;
    start = next;
  }
  // A single large tool run must not prevent the already-produced answer committing.
  // Restore its actual user/final answer as M1 would, never a partial tool protocol.
  const retained = count ? messages.slice(start) : [messages[starts.at(-1)!]!, messages.at(-1)!];
  return { messages: retained, contextState };
}

export function jsonRoundTrip(value: unknown): {
  messages: StoredAgentMessage[];
  contextState: unknown;
} {
  let data: string | undefined;
  try {
    data = JSON.stringify(jsonClone(value));
  } catch {
    throw new Error("CONTEXT_NOT_SERIALIZABLE");
  }
  if (!data || Buffer.byteLength(data, "utf8") > MAX_CONTEXT_BYTES)
    throw new Error("CONTEXT_TOO_LARGE");
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error("CONTEXT_INVALID_JSON");
  }
  if (!plain(parsed) || !Array.isArray(parsed.messages)) throw new Error("CONTEXT_BAD_ENVELOPE");
  return parsed as { messages: StoredAgentMessage[]; contextState: unknown };
}

/** Default decoder for this repository's actual Agent ContextState. */
export function decodeRuntimeContextState(value: unknown): ContextState | undefined {
  if (
    !plain(value) ||
    !(value.summary === null || typeof value.summary === "string") ||
    !Number.isSafeInteger(value.compactedTurnCount) ||
    (value.compactedTurnCount as number) < 0 ||
    (Number(value.compactedTurnCount) > 0 &&
      !(typeof value.summary === "string" && value.summary.trim()))
  )
    return undefined;
  return { summary: value.summary, compactedTurnCount: value.compactedTurnCount as number };
}
