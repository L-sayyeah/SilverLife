import type { PoolClient } from "pg";

export async function migratePlanning(tx: PoolClient): Promise<void> {
  await tx.query(`
    CREATE TABLE workflow_checkpoints (
      run_id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      revision BIGINT NOT NULL CHECK(revision>=0), snapshot JSONB NOT NULL,
      paused BOOLEAN NOT NULL DEFAULT false, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX workflow_checkpoints_session ON workflow_checkpoints(user_id,session_id);
    CREATE TABLE business_results (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, task_id TEXT, kind TEXT NOT NULL,
      data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX business_results_session ON business_results(user_id,session_id,created_at,id);
    INSERT INTO silverlife_domain_migrations(version) VALUES (3);
  `);
}
