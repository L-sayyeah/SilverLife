import { randomUUID } from "node:crypto";
import { decodeImageUploads } from "../image-input.ts";
import { assertTurnImages, saveTurnImages, messageImagesSql, type StoredImage } from "./images.ts";
import type { PoolClient } from "pg";
import type { PgMemoryDatabase } from "./database.js";
import { PgSessionRepository } from "./session-repository.js";
import type { PgAgentContextStore } from "./context-store.ts";
import { prepareAgentContext, type AgentContextDraft } from "../context/types.ts";
import { mapMessage, mapTurn, safeSeq, type MessageRow, type TurnRow } from "./rows.js";
import {
  assertIdentity,
  assertText,
  MemoryConflictError,
  type ConversationMessage,
  type FinishTurnInput,
  type MemoryPrincipal,
  type Page,
  type StartTurnInput,
  type TurnRecord,
  type TurnSource,
} from "./types.js";

export interface PgConversationStoreOptions {
  instanceId?: string;
  /** Lease expiry for crashed/inactive workers; service renews every ~1/3 interval. */
  leaseSeconds?: number;
}

export class PgConversationStore {
  readonly instanceId: string;
  readonly leaseSeconds: number;

  constructor(
    private readonly database: PgMemoryDatabase,
    private readonly sessions: PgSessionRepository,
    options: PgConversationStoreOptions = {},
  ) {
    this.instanceId = options.instanceId ?? randomUUID();
    assertIdentity(this.instanceId, "INSTANCE_ID");
    this.leaseSeconds = options.leaseSeconds ?? 120;
    if (
      !Number.isSafeInteger(this.leaseSeconds) ||
      this.leaseSeconds < 10 ||
      this.leaseSeconds > 3600
    )
      throw new Error("INVALID_LEASE_SECONDS");
  }

  /** 必须由已锁定 session row 的事务调用，用原子计数生成每会话消息序号。 */
  private async appendMessage(
    tx: PoolClient,
    sessionId: string,
    turnId: string,
    role: "user" | "assistant",
    source: "user" | TurnSource,
    content: string,
  ): Promise<number> {
    const next = await tx.query<{ next_seq: string | number }>(
      "UPDATE sessions SET next_seq=next_seq+1,updated_at=now() WHERE id=$1 RETURNING next_seq",
      [sessionId],
    );
    const seq = safeSeq(next.rows[0]!.next_seq);
    await tx.query(
      `INSERT INTO conversation_messages
      (id,session_id,turn_id,seq,role,source,content)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), sessionId, turnId, seq, role, source, content],
    );
    return seq;
  }

  /**
   * Durable intent is committed before model/tool execution.
   * The session row lock makes same-session requests serializable (other sessions remain concurrent).
   */
  async startTurn(
    p: MemoryPrincipal,
    sessionId: string,
    input: StartTurnInput,
  ): Promise<{ turn: TurnRecord; created: boolean }> {
    assertIdentity(input.requestId, "REQUEST_ID");
    assertText(input.input, "USER_INPUT", 16_000);
    const images = decodeImageUploads(input.images);
    const source = input.source ?? "agent";
    if (!["agent", "workflow", "session"].includes(source)) throw new Error("INVALID_TURN_SOURCE");

    return this.database.transaction(async (tx) => {
      const session = await this.sessions.lockOwned(tx, p, sessionId);
      // Refresh expired pending intents ONLY for this locked session. No replay.
      await tx.query(
        `UPDATE conversation_turns SET status='interrupted',error_code='LEASE_EXPIRED',
        lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
        WHERE session_id=$1 AND status='pending' AND lease_expires_at<=now()`,
        [sessionId],
      );
      const old = await tx.query<TurnRow>(
        "SELECT * FROM conversation_turns WHERE session_id=$1 AND request_id=$2",
        [sessionId, input.requestId],
      );
      if (old.rows[0]) {
        await assertTurnImages(tx, old.rows[0].id, images);
        if (old.rows[0].input !== input.input || old.rows[0].source !== source)
          throw new MemoryConflictError("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT");
        return { turn: mapTurn(old.rows[0]), created: false };
      }
      if (session.status !== "active") throw new MemoryConflictError("SESSION_ARCHIVED");
      const pending = await tx.query(
        "SELECT 1 FROM conversation_turns WHERE session_id=$1 AND status='pending' LIMIT 1",
        [sessionId],
      );
      if (pending.rows[0]) throw new MemoryConflictError("SESSION_HAS_PENDING_TURN");

      const id = randomUUID();
      const created = await tx.query<TurnRow>(
        `INSERT INTO conversation_turns
        (id,session_id,request_id,source,status,input,lease_owner,lease_expires_at)
        VALUES($1,$2,$3,$4,'pending',$5,$6,now()+($7::int * interval '1 second'))
        RETURNING *`,
        [id, sessionId, input.requestId, source, input.input, this.instanceId, this.leaseSeconds],
      );
      await this.appendMessage(tx, sessionId, id, "user", "user", input.input);
      await saveTurnImages(tx, sessionId, id, images);
      return { turn: mapTurn(created.rows[0]!), created: true };
    });
  }

  async getTurn(
    p: MemoryPrincipal,
    sessionId: string,
    requestId: string,
  ): Promise<TurnRecord | undefined> {
    await this.sessions.get(p, sessionId);
    assertIdentity(requestId, "REQUEST_ID");
    const r = await this.database.query<TurnRow>(
      "SELECT * FROM conversation_turns WHERE session_id=$1 AND request_id=$2",
      [sessionId, requestId],
    );
    return r.rows[0] ? mapTurn(r.rows[0]) : undefined;
  }

  /** Periodically refreshes a running request's lease. A lost/expired lease is fatal. */
  async renewLease(p: MemoryPrincipal, sessionId: string, requestId: string): Promise<void> {
    await this.sessions.get(p, sessionId);
    const r = await this.database.query(
      `UPDATE conversation_turns SET
      lease_expires_at=now()+($4::int * interval '1 second')
      WHERE session_id=$1 AND request_id=$2 AND lease_owner=$3
        AND status='pending' AND lease_expires_at>now() RETURNING id`,
      [sessionId, requestId, this.instanceId, this.leaseSeconds],
    );
    if (r.rowCount !== 1) throw new MemoryConflictError("TURN_LEASE_LOST");
  }

  /** Final status and assistant message commit in ONE transaction. */
  async finishTurn(
    p: MemoryPrincipal,
    sessionId: string,
    input: FinishTurnInput,
    options: { contextStore?: PgAgentContextStore; contextSnapshot?: AgentContextDraft } = {},
  ): Promise<TurnRecord> {
    if (Boolean(options.contextStore) !== Boolean(options.contextSnapshot))
      throw new Error("CONTEXT_STORE_AND_SNAPSHOT_REQUIRED_TOGETHER");
    if (options.contextSnapshot && input.status !== "completed")
      throw new Error("CONTEXT_SNAPSHOT_ONLY_FOR_COMPLETED_TURN");
    assertIdentity(input.requestId, "REQUEST_ID");
    if (!["completed", "failed", "cancelled"].includes(input.status))
      throw new Error("INVALID_TURN_STATUS");
    if (input.status === "completed") assertText(input.output ?? "", "ASSISTANT_OUTPUT", 32_000);
    if (
      input.output !== undefined &&
      (typeof input.output !== "string" || input.output.length > 32_000)
    )
      throw new Error("INVALID_ASSISTANT_OUTPUT");
    if (input.errorCode !== undefined) assertIdentity(input.errorCode, "ERROR_CODE");
    const output = input.output ?? null;
    const code = input.errorCode ?? null;

    return this.database.transaction(async (tx) => {
      await this.sessions.lockOwned(tx, p, sessionId);
      const r = await tx.query<TurnRow>(
        "SELECT * FROM conversation_turns WHERE session_id=$1 AND request_id=$2 FOR UPDATE",
        [sessionId, input.requestId],
      );
      const old = r.rows[0];
      if (!old) throw new MemoryConflictError("TURN_NOT_FOUND");
      if (old.status !== "pending") {
        if (old.status === input.status && old.output === output && old.error_code === code)
          return mapTurn(old);
        throw new MemoryConflictError("TURN_ALREADY_FINALIZED");
      }
      if (old.lease_owner !== this.instanceId || !old.lease_expires_at)
        throw new MemoryConflictError("TURN_LEASE_LOST");

      const snapshot = options.contextSnapshot
        ? prepareAgentContext(
            options.contextSnapshot.messages,
            options.contextSnapshot.contextState,
            old.input,
            output!,
          )
        : undefined;

      const updated = await tx.query<TurnRow>(
        `UPDATE conversation_turns
        SET status=$1,output=$2,error_code=$3,lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
        WHERE id=$4 AND lease_owner=$5 AND lease_expires_at>now() RETURNING *`,
        [input.status, output, code, old.id, this.instanceId],
      );
      if (!updated.rows[0]) throw new MemoryConflictError("TURN_LEASE_LOST");
      if (output !== null) {
        const seq = await this.appendMessage(
          tx,
          sessionId,
          old.id,
          "assistant",
          old.source,
          output,
        );
        if (options.contextStore && snapshot)
          await options.contextStore.saveCommittedTurn(tx, sessionId, old.id, seq, snapshot);
      }
      return mapTurn(updated.rows[0]);
    });
  }

  async listMessages(
    p: MemoryPrincipal,
    sessionId: string,
    options: {
      limit?: number;
      beforeSeq?: number;
    } = {},
  ): Promise<Page<ConversationMessage>> {
    await this.sessions.get(p, sessionId);
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new Error("INVALID_PAGE_LIMIT");
    if (
      options.beforeSeq !== undefined &&
      (!Number.isSafeInteger(options.beforeSeq) || options.beforeSeq < 1)
    )
      throw new Error("INVALID_MESSAGE_CURSOR");
    const rows = await this.database.query<MessageRow>(
      `SELECT m.*,${messageImagesSql} FROM conversation_messages m
      WHERE m.session_id=$1 AND ($2::bigint IS NULL OR m.seq<$2::bigint)
      ORDER BY m.seq DESC LIMIT $3`,
      [sessionId, options.beforeSeq ?? null, limit + 1],
    );
    const hasMore = rows.rows.length > limit;
    const items = rows.rows.slice(0, limit).reverse().map(mapMessage);
    return { items, nextCursor: hasMore && items.length ? String(items[0]!.seq) : null };
  }

  /** M1 deliberately projects only confirmed user/assistant dialog, never tool-internal messages. */
  async getCompletedHistory(
    p: MemoryPrincipal,
    sessionId: string,
    maxMessages = 48,
  ): Promise<ConversationMessage[]> {
    await this.sessions.get(p, sessionId);
    if (
      !Number.isSafeInteger(maxMessages) ||
      maxMessages < 2 ||
      maxMessages > 200 ||
      maxMessages % 2 !== 0
    )
      throw new Error("INVALID_HISTORY_LIMIT");
    const result = await this.database.query<MessageRow>(
      `SELECT m.*,${messageImagesSql} FROM conversation_messages m
      JOIN conversation_turns t ON t.id=m.turn_id AND t.session_id=m.session_id
      WHERE m.session_id=$1 AND t.status='completed'
      ORDER BY m.seq DESC LIMIT $2`,
      [sessionId, maxMessages],
    );
    return result.rows.reverse().map(mapMessage);
  }

  /** Owner/session checked before returning private raster bytes. */
  async getImage(
    p: MemoryPrincipal,
    sessionId: string,
    imageId: string,
  ): Promise<StoredImage | undefined> {
    await this.sessions.get(p, sessionId);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(imageId)) return undefined;
    const result = await this.database.query<{
      id: string;
      name: string;
      mime_type: "image/jpeg" | "image/png";
      data: Buffer;
    }>("SELECT id,name,mime_type,data FROM conversation_images WHERE session_id=$1 AND id=$2", [
      sessionId,
      imageId,
    ]);
    const x = result.rows[0];
    return x
      ? { image: { id: x.id, name: x.name, mimeType: x.mime_type }, data: x.data }
      : undefined;
  }

  async getImageReferences(p: MemoryPrincipal, sessionId: string, turnId: string) {
    await this.sessions.get(p, sessionId);
    const rows = await this.database.query<{
      id: string;
      name: string;
      mimeType: "image/jpeg" | "image/png";
    }>(
      'SELECT id,name,mime_type AS "mimeType" FROM conversation_images WHERE session_id=$1 AND turn_id=$2 ORDER BY position',
      [sessionId, turnId],
    );
    return rows.rows;
  }

  /** Multi-worker-safe: ONLY expired leases are marked interrupted; live leases are untouched. */
  async reconcileExpired(): Promise<number> {
    const result = await this.database.query(`UPDATE conversation_turns SET
      status='interrupted',error_code='LEASE_EXPIRED',lease_owner=NULL,
      lease_expires_at=NULL,updated_at=now()
      WHERE status='pending' AND lease_expires_at<=now()`);
    return result.rowCount ?? 0;
  }
}
