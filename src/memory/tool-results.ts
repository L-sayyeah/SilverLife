import { createHash } from "node:crypto";
import type { AgentMessage } from "../agent/types.ts";
import { groupTurns, validateTurn } from "../agent/context.ts";

export interface ToolResultReference {
  ref: string;
  kind: "tool";
  title: string;
  toolName: string;
}

function retainedResults(messages: readonly AgentMessage[], allowedNames: readonly string[]) {
  const found: { reference: ToolResultReference; data: unknown }[] = [];
  const allowed = new Set(allowedNames);
  for (const turn of groupTurns(messages.filter((m) => m.role !== "system"))) {
    validateTurn(turn);
    const last = turn.at(-1);
    if (last?.role !== "assistant" || last.toolCalls !== undefined) continue;
    for (const message of turn) {
      if (message.role !== "tool" || !allowed.has(message.name)) continue;
      let payload;
      try {
        payload = JSON.parse(message.content);
      } catch {
        continue;
      }
      if (payload?.ok !== true) continue;
      const hash = createHash("sha256")
        .update(
          JSON.stringify([turn[0]!.content, message.name, message.toolCallId, message.content]),
        )
        .digest("hex");
      found.push({
        reference: {
          ref: `toolresult:${hash}`,
          kind: "tool",
          title: `${message.name} 查询结果`,
          toolName: message.name,
        },
        data: payload,
      });
    }
  }
  return found;
}

/** Only retained, successful read results are indexed. No copy of raw text is added to prompts. */
export function toolResultReferences(
  messages: readonly AgentMessage[],
  allowedNames: readonly string[],
): ToolResultReference[] {
  return retainedResults(messages, allowedNames)
    .reverse()
    .slice(0, 4)
    .map((r) => r.reference);
}

/** The host supplies current-session canonical history; hashes are references, never credentials. */
export function readConversationToolResult(
  messages: readonly AgentMessage[],
  allowedNames: readonly string[],
  ref: string,
) {
  const hit = retainedResults(messages, allowedNames).find((r) => r.reference.ref === ref);
  if (!hit) throw new Error("CONVERSATION_RESULT_UNAVAILABLE");
  return { ...hit.reference, freshness: "historical_not_live", result: hit.data };
}
