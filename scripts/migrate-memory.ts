import { loadProjectEnv } from "../src/config/env.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";

async function main() {
  loadProjectEnv();
  const database = new PgMemoryDatabase(readMemoryDatabaseOptions());
  try {
    await database.migrate();
    console.log("[Memory] M1 + M2 + M3 + M4 schema migration passed (version 4)");
  } finally {
    await database.close();
  }
}
await main().catch(() => {
  console.error(
    "[Memory] Schema migration failed; check database connectivity, permissions and schema compatibility.",
  );
  process.exitCode = 1;
});
