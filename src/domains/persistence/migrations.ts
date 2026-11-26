import type { PgMemoryDatabase } from "../../memory/persistence/database.ts";
import { migrateReminders } from "./reminders.ts";
import { migratePlanning } from "./planning.ts";
import { migrateHealth } from "./health.ts";

export async function migrateDomains(db: PgMemoryDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(717451, 2)");
    await tx.query(
      "CREATE TABLE IF NOT EXISTS silverlife_domain_migrations(version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const v = await tx.query<{ version: number }>(
      "SELECT version FROM silverlife_domain_migrations ORDER BY version DESC LIMIT 1",
    );
    const version = v.rows[0]?.version ?? 0;
    if (version > 6) throw new Error("DOMAIN_SCHEMA_TOO_NEW");
    if (version < 1)
      await tx.query(`
      CREATE TABLE agenda_events (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        data JSONB NOT NULL, version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX agenda_events_owner_date ON agenda_events(user_id, (data->>'dateExpression'), id);
      CREATE TABLE notes (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        data JSONB NOT NULL, version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX notes_owner_date ON notes(user_id, (data->>'dateExpression'), id);
      CREATE TABLE action_requests (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        request_id TEXT NOT NULL, action_key TEXT NOT NULL, tool_name TEXT NOT NULL,
        args JSONB NOT NULL, args_hash TEXT NOT NULL, preview JSONB NOT NULL, before_data JSONB,
        version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
        status TEXT NOT NULL CHECK(status IN ('pending','completed','cancelled','expired','conflict')),
        result JSONB, reference_at TIMESTAMPTZ NOT NULL, time_zone TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE(user_id,session_id,request_id,action_key)
      );
      CREATE INDEX action_requests_owner_recent ON action_requests(user_id,created_at DESC,id);
      INSERT INTO silverlife_domain_migrations(version) VALUES (1);
    `);
    if (version < 2) await migrateReminders(tx);
    if (version < 3) await migratePlanning(tx);
    if (version < 4) await migrateHealth(tx);
    if (version < 5)
      await tx.query(`
        CREATE TABLE web_accounts (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          login_name TEXT NOT NULL UNIQUE CHECK(login_name ~ '^[a-z0-9][a-z0-9_.-]{2,63}$'),
          password_hash TEXT NOT NULL CHECK(password_hash ~ '^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$')
        );
        INSERT INTO silverlife_domain_migrations(version) VALUES (5);
      `);
    if (version < 6)
      await tx.query(`
        CREATE TABLE web_signup_attempts (
          singleton BOOLEAN PRIMARY KEY CHECK(singleton),
          window_start TIMESTAMPTZ NOT NULL,
          attempts INTEGER NOT NULL CHECK(attempts > 0)
        );
        INSERT INTO silverlife_domain_migrations(version) VALUES (6);
      `);
  });
}
