import { loadProjectEnv } from "../src/config/env.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { migrateDomains } from "../src/domains/persistence/migrations.ts";
loadProjectEnv();
const db = new PgMemoryDatabase(readMemoryDatabaseOptions());
try {
  await db.migrate();
  await migrateDomains(db);
  console.log("[Agenda] Business schema v2 ready; Memory schema remains v4.");
} catch {
  console.error("[Agenda] Migration failed; check database connectivity and schema permissions.");
  process.exitCode = 1;
} finally {
  await db.close();
}
