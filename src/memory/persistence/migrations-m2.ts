import type { PgMemoryDatabase } from "./database.js";
import { M4_SCHEMA_VERSION } from "./migrations-m4.ts";

export const M2_SCHEMA_VERSION = 2;

/**
 * M1(v1) -> M2(v2) is an explicit, additive migration.
 * Same advisory lock key as M1 migration, preventing concurrent schema upgrades.
 */
export async function migrateM2(db: PgMemoryDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(717451, 1)");
    const q = await tx.query<{ version: number }>(
      "SELECT version FROM silverlife_schema_migrations ORDER BY version DESC LIMIT 1",
    );
    const version = q.rows[0]?.version ?? 0;
    if (version > M4_SCHEMA_VERSION) throw new Error("MEMORY_SCHEMA_TOO_NEW");
    if (version >= M2_SCHEMA_VERSION) return;
    if (version !== 1) throw new Error("M2_REQUIRES_M1_SCHEMA_VERSION_1");
    await tx.query(`CREATE TABLE agent_context_snapshots (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      revision BIGINT NOT NULL DEFAULT 1 CHECK(revision>=1),
      last_turn_id TEXT NOT NULL,
      last_completed_seq BIGINT NOT NULL CHECK(last_completed_seq>=1),
      version INTEGER NOT NULL CHECK(version=1),
      messages_json JSONB NOT NULL CHECK(jsonb_typeof(messages_json)='array'),
      context_state_json JSONB NOT NULL CHECK(jsonb_typeof(context_state_json)='object'),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT context_turn_fk FOREIGN KEY(session_id,last_turn_id)
        REFERENCES conversation_turns(session_id,id) ON DELETE CASCADE
    )`);
    await tx.query("INSERT INTO silverlife_schema_migrations(version) VALUES ($1)", [
      M2_SCHEMA_VERSION,
    ]);
  });
}
