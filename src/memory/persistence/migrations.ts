import type { PgMemoryDatabase } from "./database.js";
import { migrateChatImages } from "./images.ts";
import { M4_SCHEMA_VERSION } from "./migrations-m4.ts";

export const M1_SCHEMA_VERSION = 1;

/**
 * PostgreSQL 原生迁移：同一个事务 + advisory lock，避免多进程同时建表。
 * 创建 v1 基础表；识别已经升级的 v2/v3/v4，后续版本通过独立迁移逐步升级。
 */
export async function migrateM1(db: PgMemoryDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    // 常量 advisory key，限当前数据库范围；部署其他应用请更换值。
    await tx.query("SELECT pg_advisory_xact_lock(717451, 1)");
    await tx.query(`CREATE TABLE IF NOT EXISTS silverlife_schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const versionRows = await tx.query<{ version: number }>(
      "SELECT version FROM silverlife_schema_migrations ORDER BY version DESC LIMIT 1",
    );
    const current = versionRows.rows[0]?.version ?? 0;
    if (current > M4_SCHEMA_VERSION) throw new Error("MEMORY_SCHEMA_TOO_NEW");
    if (current >= M1_SCHEMA_VERSION && current <= M4_SCHEMA_VERSION) return;
    if (current !== 0) throw new Error("MEMORY_SCHEMA_UNSUPPORTED_UPGRADE");

    await tx.query(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT users_id_nonempty CHECK(length(id) BETWEEN 1 AND 128)
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
        next_seq BIGINT NOT NULL DEFAULT 0 CHECK(next_seq >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT sessions_title_nonempty CHECK(length(trim(title)) BETWEEN 1 AND 200)
      );
      CREATE TABLE conversation_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('agent','workflow','session')),
        status TEXT NOT NULL CHECK(status IN ('pending','completed','failed','cancelled','interrupted')),
        input TEXT NOT NULL,
        output TEXT,
        error_code TEXT,
        lease_owner TEXT,
        lease_expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT turns_request_unique UNIQUE(session_id,request_id),
        CONSTRAINT turns_session_id_unique UNIQUE(session_id,id),
        CONSTRAINT turns_pending_lease CHECK(
          (status <> 'pending') OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
        ),
        CONSTRAINT turns_completed_has_reply CHECK(
          status <> 'completed' OR (output IS NOT NULL AND length(trim(output)) > 0)
        )
      );
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seq BIGINT NOT NULL CHECK(seq > 0),
        role TEXT NOT NULL CHECK(role IN ('user','assistant')),
        source TEXT NOT NULL CHECK(source IN ('user','agent','workflow','session')),
        content TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT messages_session_fkey FOREIGN KEY(session_id)
          REFERENCES sessions(id) ON DELETE CASCADE,
        CONSTRAINT messages_turn_fkey FOREIGN KEY(session_id,turn_id)
          REFERENCES conversation_turns(session_id,id) ON DELETE CASCADE,
        CONSTRAINT messages_seq_unique UNIQUE(session_id,seq),
        CONSTRAINT messages_turn_role_unique UNIQUE(turn_id,role),
        CONSTRAINT messages_source_role CHECK(
          (role='user' AND source='user') OR
          (role='assistant' AND source IN ('agent','workflow','session'))
        )
      );
      CREATE INDEX ix_sessions_owner_recent
        ON sessions(user_id,status,updated_at DESC,id DESC);
      CREATE INDEX ix_messages_session_seq
        ON conversation_messages(session_id,seq DESC);
      CREATE INDEX ix_turns_session_recent
        ON conversation_turns(session_id,created_at DESC,id DESC);
      CREATE INDEX ix_turns_expired_lease
        ON conversation_turns(lease_expires_at) WHERE status='pending';
      CREATE UNIQUE INDEX ux_one_pending_turn_per_session
        ON conversation_turns(session_id) WHERE status='pending';
    `);
    await tx.query("INSERT INTO silverlife_schema_migrations(version) VALUES ($1)", [
      M1_SCHEMA_VERSION,
    ]);
  });
  await migrateChatImages(db);
}
