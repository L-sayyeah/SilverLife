import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import type {
  PgMemoryDatabaseOptions,
  PgMemoryDatabase,
} from "../src/memory/persistence/database.ts";

export const RESTORE_ACK = "I_UNDERSTAND_THIS_IS_A_DISPOSABLE_RESTORE_TEST_DB";

/** A different database on the configured server; never infer a restore target. */
export function readRestoreDatabaseOptions(
  env: NodeJS.ProcessEnv = process.env,
): PgMemoryDatabaseOptions {
  if (env.M5_RESTORE_ACK !== RESTORE_ACK) throw new Error("RESTORE_ACK_REQUIRED");
  const database = env.MEMORY_RESTORE_DB_NAME?.trim();
  if (
    !database ||
    !/^[A-Za-z0-9_]+_restore_test$/.test(database) ||
    Buffer.byteLength(database) > 63
  )
    throw new Error("RESTORE_DATABASE_MUST_END_WITH_RESTORE_TEST");
  return readTestDatabaseOptions({ ...env, TEST_POSTGRES_URL: undefined, TEST_DB_NAME: database });
}

/** Resolve through the same pg driver as the application; credentials never enter argv. */
export function postgresToolEnvironment(
  options: PgMemoryDatabaseOptions,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const client = new pg.Client(options);
  const password = options.connectionString ? client.password : options.password;
  if (password !== undefined && password !== null && typeof password !== "string")
    throw new Error("UNSUPPORTED_BACKUP_PASSWORD_PROVIDER");
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "Path",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "LANG",
    "LC_ALL",
    "LD_LIBRARY_PATH",
    "DYLD_LIBRARY_PATH",
  ])
    if (base[key] !== undefined) env[key] = base[key];
  env.PGHOST = client.host;
  env.PGPORT = String(client.port);
  env.PGUSER = client.user;
  env.PGDATABASE = client.database;
  if (typeof password === "string") {
    env.PGPASSWORD = password;
    // An explicit empty password must not silently select a different .pgpass credential.
    env.PGPASSFILE = process.platform === "win32" ? "NUL" : "/dev/null";
  } else if (base.PGPASSFILE) env.PGPASSFILE = base.PGPASSFILE;
  const ssl: unknown = client.ssl;
  env.PGSSLMODE =
    ssl === false
      ? "disable"
      : typeof ssl === "object" &&
          ssl !== null &&
          "rejectUnauthorized" in ssl &&
          ssl.rejectUnauthorized === false
        ? "require"
        : "verify-full";
  const url = options.connectionString ? new URL(options.connectionString) : undefined;
  for (const [queryKey, envKey] of [
    ["sslrootcert", "PGSSLROOTCERT"],
    ["sslcert", "PGSSLCERT"],
    ["sslkey", "PGSSLKEY"],
  ]) {
    const value = url?.searchParams.get(queryKey);
    if (value) env[envKey] = value;
  }
  const startup = url?.searchParams.get("options") ?? options.options;
  if (startup) env.PGOPTIONS = startup;
  env.PGCONNECT_TIMEOUT = "5";
  env.PGAPPNAME = "silverlife-memory-backup";
  return env;
}

export function runPostgresTool(
  tool: "pg_dump" | "pg_restore",
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  binDir?: string,
): Promise<void> {
  const executable = binDir?.trim()
    ? path.join(path.resolve(binDir), tool + (process.platform === "win32" ? ".exe" : ""))
    : tool;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...args], {
      env,
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 300_000);
    deadline.unref();
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(deadline);
      reject(
        new Error(
          error.code === "ENOENT" ? "POSTGRES_CLIENT_TOOLS_REQUIRED" : "POSTGRES_TOOL_FAILED",
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(deadline);
      // Wait for exit before callers remove temporary files or report restore status.
      if (timedOut) reject(new Error("POSTGRES_TOOL_TIMEOUT"));
      else if (code === 0) resolve();
      else reject(new Error("POSTGRES_TOOL_FAILED"));
    });
  });
}

export async function archiveHash(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function verifyArchive(file: string): Promise<void> {
  const info = await stat(file);
  const manifestInfo = await stat(file + ".sha256");
  if (!info.isFile() || !manifestInfo.isFile() || manifestInfo.size > 1024)
    throw new Error("INVALID_BACKUP_FILES");
  const manifest = (await readFile(file + ".sha256", "utf8")).trim();
  const expected = `${await archiveHash(file)}  ${path.basename(file)}`;
  if (manifest !== expected) throw new Error("BACKUP_CHECKSUM_MISMATCH");
}

/** Refuse objects in every user schema, including views, sequences, functions and types. */
export async function assertEmptyRestoreTarget(
  db: PgMemoryDatabase,
  expected: string,
): Promise<void> {
  const r = await db.query<{ name: string; occupied: boolean }>(`SELECT current_database() AS name,
    EXISTS(SELECT 1 FROM pg_namespace n
      WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','public'))
    OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
    OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
    OR EXISTS(SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema')
    OR EXISTS(SELECT 1 FROM pg_extension WHERE extname<>'plpgsql') AS occupied`);
  if (r.rows[0]?.name !== expected) throw new Error("RESTORE_TARGET_MISMATCH");
  if (r.rows[0].occupied) throw new Error("RESTORE_TARGET_NOT_EMPTY");
}
