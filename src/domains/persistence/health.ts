import type { PoolClient } from "pg";
export async function migrateHealth(tx: PoolClient): Promise<void> {
  await tx.query(`CREATE TABLE health_records (
    id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    data JSONB NOT NULL CHECK(data->>'kind'='health'),version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX health_records_owner_metric_date ON health_records(user_id,(data->>'metric'),(data->>'dateExpression'),id);
  INSERT INTO silverlife_domain_migrations(version) VALUES (4);`);
}
