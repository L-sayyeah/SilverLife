import path from "node:path";
import { loadProjectEnv } from "../src/config/env.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { PgMemoryIntegrityInspector } from "../src/memory/reliability/integrity.ts";
import {
  assertEmptyRestoreTarget,
  postgresToolEnvironment,
  readRestoreDatabaseOptions,
  runPostgresTool,
  verifyArchive,
} from "./memory-backup-support.ts";

async function main() {
  loadProjectEnv();
  if (process.argv.length > 2) throw new Error("INVALID_RESTORE_ARGUMENTS");
  const options = readRestoreDatabaseOptions();
  if (!process.env.BACKUP_FILE?.trim()) throw new Error("BACKUP_FILE_REQUIRED");
  const file = path.resolve(process.env.BACKUP_FILE);
  await verifyArchive(file);
  const env = postgresToolEnvironment(options);
  await runPostgresTool("pg_restore", ["--list", file], env, process.env.PG_BIN_DIR);
  const db = new PgMemoryDatabase(options);
  try {
    const expected = process.env.MEMORY_RESTORE_DB_NAME!.trim();
    await assertEmptyRestoreTarget(db, expected);
    // No --clean, --create or automatic retry. A failure rolls back this restore transaction.
    await runPostgresTool(
      "pg_restore",
      [
        `--dbname=${expected}`,
        "--single-transaction",
        "--exit-on-error",
        "--no-owner",
        "--no-privileges",
        file,
      ],
      env,
      process.env.PG_BIN_DIR,
    );
    const v = await db.query<{ version: number }>(
      "SELECT MAX(version) AS version FROM silverlife_schema_migrations",
    );
    if (v.rows[0]?.version !== 4) throw new Error("RESTORED_SCHEMA_NOT_V4");
    const report = await new PgMemoryIntegrityInspector(db).inspect();
    console.log(JSON.stringify(report));
    if (!report.healthy) throw new Error("RESTORED_MEMORY_INTEGRITY_FAILED");
    console.log("[Memory] Restore into an empty dedicated test database passed (schema v4).");
  } finally {
    await db.close();
  }
}
await main().catch(() => {
  console.error(
    "[Memory] Restore test failed; verify acknowledgement, empty _restore_test target, checksum and client tools. No automatic retry.",
  );
  process.exitCode = 1;
});
