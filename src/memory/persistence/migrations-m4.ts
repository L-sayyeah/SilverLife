import type { PgMemoryDatabase } from "./database.ts";

export const M4_SCHEMA_VERSION = 4;

/** Add a lexical search index without rewriting M1/M2/M3 records. */
export async function migrateM4(db: PgMemoryDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(717451, 1)");
    const result = await tx.query<{ version: number }>(
      "SELECT version FROM silverlife_schema_migrations ORDER BY version DESC LIMIT 1",
    );
    const version = result.rows[0]?.version ?? 0;
    if (version > M4_SCHEMA_VERSION) throw new Error("MEMORY_SCHEMA_TOO_NEW");
    if (version === M4_SCHEMA_VERSION) return;
    if (version !== 3) throw new Error("M4_REQUIRES_M3_SCHEMA_VERSION_3");
    await tx.query("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public");
    // Extensions are database-wide, including when migrating an isolated test schema.
    const extension = await tx.query<{ schema_name: string }>(
      `SELECT n.nspname AS schema_name FROM pg_extension e
       JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm'`,
    );
    const namespace = extension.rows[0]?.schema_name;
    if (!namespace) throw new Error("M4_TRGM_EXTENSION_NOT_FOUND");
    const quotedNamespace = '"' + namespace.replaceAll('"', '""') + '"';
    await tx.query(`CREATE INDEX ix_m4_conversation_content_trgm
      ON conversation_messages USING GIN (normalize(content, NFKC) ${quotedNamespace}.gin_trgm_ops)
      WHERE role='user' AND source='user'`);
    await tx.query("INSERT INTO silverlife_schema_migrations(version) VALUES ($1)", [
      M4_SCHEMA_VERSION,
    ]);
  });
}
