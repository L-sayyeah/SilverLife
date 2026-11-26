import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import {
  readMemoryDatabaseOptions,
  readTestDatabaseOptions,
} from "../src/memory/persistence/config.ts";
import { archiveHash, postgresToolEnvironment, runPostgresTool } from "./memory-backup-support.ts";

async function main() {
  loadProjectEnv();
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--test"))
    throw new Error("INVALID_BACKUP_ARGUMENTS");
  const options = args[0] === "--test" ? readTestDatabaseOptions() : readMemoryDatabaseOptions();
  const env = postgresToolEnvironment(options);
  // Check tools before creating files; no local PostgreSQL server is required.
  await runPostgresTool("pg_dump", ["--version"], env, process.env.PG_BIN_DIR);
  await runPostgresTool("pg_restore", ["--version"], env, process.env.PG_BIN_DIR);
  const dir = path.resolve(
    process.env.MEMORY_BACKUP_DIR || path.join(path.dirname(PROJECT_ENV_PATH), "backups"),
  );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = `silverlife_${new Date().toISOString().replaceAll(/[:.]/g, "-")}_${randomUUID()}.dump`;
  const file = path.join(dir, name);
  const temporary = file + ".partial";
  let published = false;
  try {
    const handle = await open(temporary, "wx", 0o600);
    await handle.close();
    await runPostgresTool(
      "pg_dump",
      ["--format=custom", "--no-owner", "--no-privileges", `--file=${temporary}`],
      env,
      process.env.PG_BIN_DIR,
    );
    await runPostgresTool("pg_restore", ["--list", temporary], env, process.env.PG_BIN_DIR);
    const hash = await archiveHash(temporary);
    await writeFile(file + ".sha256", `${hash}  ${name}\n`, { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
    published = true;
    console.log(`[Memory] Backup archive and SHA256 created: ${file}`);
  } finally {
    if (!published) {
      await unlink(temporary).catch(() => undefined);
      await unlink(file + ".sha256").catch(() => undefined);
    }
  }
}
await main().catch((error) => {
  const code =
    error instanceof Error && error.message === "POSTGRES_CLIENT_TOOLS_REQUIRED"
      ? error.message
      : "MEMORY_BACKUP_FAILED";
  console.error(
    `[Memory] ${code}; check PG_BIN_DIR, database connectivity and backup permissions.`,
  );
  process.exitCode = 1;
});
