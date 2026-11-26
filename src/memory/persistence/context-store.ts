import type { PoolClient } from "pg";
import type { PgMemoryDatabase } from "./database.js";
import type { PgSessionRepository } from "./session-repository.js";
import type { MemoryPrincipal } from "./types.js";
import {
  jsonRoundTrip,
  validateAgentMessages,
  type AgentContextDraft,
  type PersistedAgentContext,
} from "../context/types.js";

interface ContextRow {
  session_id: string;
  revision: string | number;
  last_turn_id: string;
  last_completed_seq: string | number;
  version: number;
  messages_json: unknown;
  context_state_json: unknown;
  updated_at: Date;
  turn_input: string;
  turn_output: string;
}

const safeInt = (v: string | number) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("CONTEXT_INVALID_DB_SEQUENCE");
  return n;
};

/** Transactional M2 Agent context store, separate from M1 visible conversation. */
export class PgAgentContextStore {
  constructor(
    private readonly db: PgMemoryDatabase,
    private readonly sessions: PgSessionRepository,
  ) {}

  /** Called ONLY inside PgConversationStore.finishTurn's existing transaction. */
  async saveCommittedTurn(
    tx: PoolClient,
    sessionId: string,
    turnId: string,
    lastCompletedSeq: number,
    draft: AgentContextDraft,
  ): Promise<void> {
    const normalized = jsonRoundTrip(draft);
    validateAgentMessages(normalized.messages);
    if (
      typeof normalized.contextState !== "object" ||
      normalized.contextState === null ||
      Array.isArray(normalized.contextState)
    )
      throw new Error("CONTEXT_STATE_NOT_OBJECT");

    const saved = await tx.query(
      `INSERT INTO agent_context_snapshots
      (session_id,revision,last_turn_id,last_completed_seq,version,messages_json,context_state_json)
      VALUES ($1,1,$2,$3,1,$4::jsonb,$5::jsonb)
      ON CONFLICT (session_id) DO UPDATE SET
        revision=agent_context_snapshots.revision+1,
        last_turn_id=excluded.last_turn_id,
        last_completed_seq=excluded.last_completed_seq,
        version=excluded.version,
        messages_json=excluded.messages_json,
        context_state_json=excluded.context_state_json,
        updated_at=now()
      WHERE agent_context_snapshots.last_completed_seq < excluded.last_completed_seq
      RETURNING revision`,
      [
        sessionId,
        turnId,
        lastCompletedSeq,
        JSON.stringify(normalized.messages),
        JSON.stringify(normalized.contextState),
      ],
    );
    if (saved.rowCount !== 1) throw new Error("CONTEXT_REVISION_NOT_ADVANCED");
  }

  /**
   * Only a snapshot covering the LAST committed visible conversation is reusable.
   * If a Workflow or an M1-only writer committed after it, safely fall back to M1.
   */
  async loadCurrent<TState = unknown>(
    principal: MemoryPrincipal,
    sessionId: string,
  ): Promise<PersistedAgentContext<TState> | undefined> {
    await this.sessions.get(principal, sessionId); // owner checked, not merely sessionId existence
    const rows = await this.db.query<ContextRow>(
      `SELECT c.*, t.input AS turn_input, t.output AS turn_output
      FROM agent_context_snapshots c
      JOIN sessions s ON s.id=c.session_id AND s.user_id=$2
      JOIN conversation_turns t ON t.session_id=c.session_id AND t.id=c.last_turn_id AND t.status='completed'
      WHERE c.session_id=$1
        AND c.last_completed_seq=(
          SELECT COALESCE(MAX(m.seq),0)
          FROM conversation_messages m
          JOIN conversation_turns t
            ON t.id=m.turn_id AND t.session_id=m.session_id
          WHERE m.session_id=$1 AND t.status='completed'
        )`,
      [sessionId, principal.userId],
    );
    const r = rows.rows[0];
    if (!r) return undefined;
    if (r.version !== 1) return undefined;
    const parsed = jsonRoundTrip({ messages: r.messages_json, contextState: r.context_state_json });
    const messages = validateAgentMessages(parsed.messages);
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    if (lastUser?.content !== r.turn_input || messages.at(-1)?.content !== r.turn_output)
      throw new Error("CONTEXT_COMMITTED_TURN_MISMATCH");
    if (
      typeof parsed.contextState !== "object" ||
      parsed.contextState === null ||
      Array.isArray(parsed.contextState)
    )
      throw new Error("CONTEXT_STATE_NOT_OBJECT");
    return {
      sessionId: r.session_id,
      revision: safeInt(r.revision),
      lastTurnId: r.last_turn_id,
      lastCompletedSeq: safeInt(r.last_completed_seq),
      updatedAt: r.updated_at.toISOString(),
      version: 1,
      messages,
      contextState: parsed.contextState as TState,
    };
  }
}
