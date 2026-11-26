import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { PgMemoryDatabase } from "./database.js";
import { mapSession, type SessionRow } from "./rows.js";
import {
  assertIdentity,
  assertText,
  MemoryAccessError,
  MemoryConflictError,
  type MemoryPrincipal,
  type Page,
  type SessionRecord,
  type SessionStatus,
} from "./types.js";

function encodeCursor(row: SessionRecord): string {
  return Buffer.from(JSON.stringify([row.updatedAt, row.id])).toString("base64url");
}
function parseCursor(cursor: string): [string, string] {
  try {
    if (cursor.length > 512) throw new Error();
    const obj: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (
      !Array.isArray(obj) ||
      obj.length !== 2 ||
      typeof obj[0] !== "string" ||
      !Number.isFinite(Date.parse(obj[0])) ||
      typeof obj[1] !== "string"
    )
      throw new Error();
    assertIdentity(obj[1], "SESSION_ID");
    return [new Date(obj[0]).toISOString(), obj[1]];
  } catch {
    throw new Error("INVALID_SESSION_CURSOR");
  }
}

export class PgSessionRepository {
  constructor(private readonly database: PgMemoryDatabase) {}

  /** 仅供可信注册入口使用：不要让 Tool/LLM 自行创建或选择 userId。 */
  async registerUser(userId: string): Promise<void> {
    assertIdentity(userId, "USER_ID");
    await this.database.query("INSERT INTO users(id) VALUES($1) ON CONFLICT(id) DO NOTHING", [
      userId,
    ]);
  }

  async create(principal: MemoryPrincipal, title = "新会话"): Promise<SessionRecord> {
    assertIdentity(principal.userId, "USER_ID");
    assertText(title, "SESSION_TITLE", 200);
    const id = randomUUID();
    // FK on users rejects unregistered principals; do not silently register.
    const found = await this.database.query<{ id: string }>("SELECT id FROM users WHERE id=$1", [
      principal.userId,
    ]);
    if (found.rowCount === 0) throw new Error("USER_NOT_REGISTERED");
    const result = await this.database.query<SessionRow>(
      `INSERT INTO sessions(id,user_id,title) VALUES($1,$2,$3) RETURNING *`,
      [id, principal.userId, title.trim()],
    );
    return mapSession(result.rows[0]!);
  }

  async get(principal: MemoryPrincipal, sessionId: string): Promise<SessionRecord> {
    assertIdentity(principal.userId, "USER_ID");
    assertIdentity(sessionId, "SESSION_ID");
    const result = await this.database.query<SessionRow>(
      "SELECT * FROM sessions WHERE id=$1 AND user_id=$2",
      [sessionId, principal.userId],
    );
    if (!result.rows[0]) throw new MemoryAccessError();
    return mapSession(result.rows[0]);
  }

  /** 会话级事务串行化锁；写消息、改名、归档和删除均按相同锁顺序进行。 */
  async lockOwned(
    tx: PoolClient,
    principal: MemoryPrincipal,
    sessionId: string,
  ): Promise<SessionRecord> {
    assertIdentity(principal.userId, "USER_ID");
    assertIdentity(sessionId, "SESSION_ID");
    const found = await tx.query<SessionRow>(
      "SELECT * FROM sessions WHERE id=$1 AND user_id=$2 FOR UPDATE",
      [sessionId, principal.userId],
    );
    if (!found.rows[0]) throw new MemoryAccessError();
    return mapSession(found.rows[0]);
  }

  async list(
    principal: MemoryPrincipal,
    options: {
      limit?: number;
      cursor?: string;
      status?: SessionStatus;
    } = {},
  ): Promise<Page<SessionRecord>> {
    assertIdentity(principal.userId, "USER_ID");
    const limit = options.limit ?? 25;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error("INVALID_PAGE_LIMIT");
    const status = options.status ?? "active";
    if (status !== "active" && status !== "archived") throw new Error("INVALID_SESSION_STATUS");
    const cursor = options.cursor ? parseCursor(options.cursor) : undefined;
    const result = await this.database.query<SessionRow>(
      `
      SELECT * FROM sessions
      WHERE user_id=$1 AND status=$2
        AND ($3::timestamptz IS NULL OR (updated_at,id) < ($3::timestamptz,$4::text))
      ORDER BY updated_at DESC,id DESC LIMIT $5
    `,
      [principal.userId, status, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
    );
    const hasNext = result.rows.length > limit;
    const items = result.rows.slice(0, limit).map(mapSession);
    return {
      items,
      nextCursor: hasNext && items.length > 0 ? encodeCursor(items[items.length - 1]!) : null,
    };
  }

  async rename(
    principal: MemoryPrincipal,
    sessionId: string,
    title: string,
  ): Promise<SessionRecord> {
    assertText(title, "SESSION_TITLE", 200);
    return this.database.transaction(async (tx) => {
      await this.lockOwned(tx, principal, sessionId);
      const result = await tx.query<SessionRow>(
        "UPDATE sessions SET title=$1,updated_at=now() WHERE id=$2 RETURNING *",
        [title.trim(), sessionId],
      );
      return mapSession(result.rows[0]!);
    });
  }

  async setStatus(
    principal: MemoryPrincipal,
    sessionId: string,
    status: SessionStatus,
  ): Promise<SessionRecord> {
    if (status !== "active" && status !== "archived") throw new Error("INVALID_SESSION_STATUS");
    return this.database.transaction(async (tx) => {
      await this.lockOwned(tx, principal, sessionId);
      const result = await tx.query<SessionRow>(
        "UPDATE sessions SET status=$1,updated_at=now() WHERE id=$2 RETURNING *",
        [status, sessionId],
      );
      return mapSession(result.rows[0]!);
    });
  }

  /** 硬删除会话；外键级联清除消息、轮次、M2 快照和以该会话为来源的 M3 事实。 */
  async delete(principal: MemoryPrincipal, sessionId: string): Promise<void> {
    await this.database.transaction(async (tx) => {
      await this.lockOwned(tx, principal, sessionId);
      const pending = await tx.query(
        "SELECT 1 FROM conversation_turns WHERE session_id=$1 AND status='pending' LIMIT 1",
        [sessionId],
      );
      if (pending.rows[0]) throw new MemoryConflictError("SESSION_HAS_PENDING_TURN");
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('workflow_checkpoints')::text AS name",
          )
        ).rows[0]?.name
      ) {
        const uncertain = await tx.query(
          "SELECT 1 FROM workflow_checkpoints WHERE user_id=$1 AND session_id=$2 AND snapshot->>'status'='running' AND snapshot->>'executionState'='executing' LIMIT 1",
          [principal.userId, sessionId],
        );
        if (uncertain.rows.length) throw new MemoryConflictError("SESSION_HAS_PENDING_WORKFLOW");
      }
      // 删除会话时，待确认的业务草稿必须一并失效；否则删除后仍可用原版本确认。
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('action_requests')::text AS name",
          )
        ).rows[0]?.name
      ) {
        await tx.query(
          "UPDATE action_requests SET status='cancelled', updated_at=now() WHERE session_id=$1 AND user_id=$2 AND status='pending'",
          [sessionId, principal.userId],
        );
      }
      await tx.query("DELETE FROM sessions WHERE id=$1 AND user_id=$2", [
        sessionId,
        principal.userId,
      ]);
    });
  }
}
