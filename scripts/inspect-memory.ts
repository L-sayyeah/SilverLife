import { loadProjectEnv } from "../src/config/env.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { PgMemoryIntegrityInspector } from "../src/memory/reliability/integrity.ts";

async function main() {
  loadProjectEnv();
  const db = new PgMemoryDatabase(readMemoryDatabaseOptions());
  try {
    // Read-only: no migration, lease reconciliation or payload logging.
    const report = await new PgMemoryIntegrityInspector(db).inspect();
    console.log(JSON.stringify(report, null, 2));
    if (!report.healthy) process.exitCode = 1;
  } finally {
    await db.close();
  }
}
await main().catch(() => {
  console.error("[Memory] Integrity inspection failed; check connectivity and existing schema.");
  process.exitCode = 1;
});
