import type { PgMemoryDatabase } from "./database.js";
import { M4_SCHEMA_VERSION } from "./migrations-m4.ts";

export const M3_SCHEMA_VERSION = 3;

/** Explicit v2 -> v3 migration. Audit intentionally never copies the fact text. */
export async function migrateM3(db: PgMemoryDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(717451, 1)");
    const q = await tx.query<{ version: number }>(
      "SELECT version FROM silverlife_schema_migrations ORDER BY version DESC LIMIT 1",
    );
    const version = q.rows[0]?.version ?? 0;
    if (version > M4_SCHEMA_VERSION) throw new Error("MEMORY_SCHEMA_TOO_NEW");
    if (version >= M3_SCHEMA_VERSION) return;
    if (version !== 2) throw new Error("M3_REQUIRES_M2_SCHEMA_VERSION_2");
    await tx.query(`
      -- Composite keys keep profile provenance bound to the same owner/session.
      ALTER TABLE sessions ADD CONSTRAINT sessions_owner_id_unique UNIQUE(user_id,id);
      ALTER TABLE conversation_messages ADD CONSTRAINT messages_id_session_unique UNIQUE(id,session_id);
      CREATE TABLE user_profile_facts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL CHECK(category IN ('communication','food','lifestyle','accessibility','other')),
        fact_key TEXT NOT NULL CHECK(fact_key ~ '^[a-z][a-z0-9_]{0,63}$'),
        value_json JSONB NOT NULL CHECK(
          jsonb_typeof(value_json)='object' AND
          value_json ? 'text' AND
          jsonb_typeof(value_json->'text')='string' AND
          length(trim(value_json->>'text')) BETWEEN 1 AND 2048 AND
          value_json - 'text' = '{}'::jsonb
        ),
        version INTEGER NOT NULL CHECK(version >= 1),
        source_kind TEXT NOT NULL CHECK(source_kind IN ('user_direct','user_message')),
        source_session_id TEXT,
        source_message_id TEXT,
        expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT profile_user_fact UNIQUE(user_id,category,fact_key),
        CONSTRAINT profile_source_owner_fk FOREIGN KEY(user_id,source_session_id)
          REFERENCES sessions(user_id,id) ON DELETE CASCADE,
        CONSTRAINT profile_source_message_fk FOREIGN KEY(source_message_id,source_session_id)
          REFERENCES conversation_messages(id,session_id) ON DELETE CASCADE,
        CONSTRAINT profile_source_shape CHECK(
          (source_kind='user_direct' AND source_session_id IS NULL AND source_message_id IS NULL)
          OR
          (source_kind='user_message' AND source_session_id IS NOT NULL AND source_message_id IS NOT NULL)
        )
      );
      CREATE INDEX ix_profile_user_active ON user_profile_facts(user_id,category,fact_key);
      CREATE INDEX ix_profile_expiry ON user_profile_facts(expires_at) WHERE expires_at IS NOT NULL;
      CREATE TABLE user_profile_suppressions (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL CHECK(category IN ('communication','food','lifestyle','accessibility','other')),
        fact_key TEXT NOT NULL CHECK(fact_key ~ '^[a-z][a-z0-9_]{0,63}$'),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY(user_id,category,fact_key)
      );
      CREATE TABLE user_profile_audit (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        fact_key TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('created','updated','forgotten')),
        version INTEGER NOT NULL CHECK(version>=1),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX ix_profile_audit_user_time ON user_profile_audit(user_id,created_at DESC,id DESC);
      CREATE INDEX ix_profile_audit_key_version ON user_profile_audit(user_id,category,fact_key,version DESC);
    `);
    await tx.query("INSERT INTO silverlife_schema_migrations(version) VALUES ($1)", [
      M3_SCHEMA_VERSION,
    ]);
  });
}
