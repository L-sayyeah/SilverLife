import { loadProjectEnv } from "../src/config/env.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";

async function main() {
  loadProjectEnv();
  const database = new PgMemoryDatabase(readMemoryDatabaseOptions());
  try {
    const result = await database.query<{ connected: number }>("SELECT 1 AS connected");
    if (result.rows[0]?.connected !== 1) throw new Error("DATABASE_CHECK_FAILED");
    console.log("[Memory] PostgreSQL connection passed (read-only)");
  } finally {
    await database.close();
  }
}
await main().catch(() => {
  console.error(
    "[Memory] Database connection failed; check DB_* or DATABASE_URL, credentials and network.",
  );
  process.exitCode = 1;
});
