import type { PgMemoryDatabaseOptions } from "./database.ts";

function integer(value: string | undefined, fallback: number, max: number, label: string): number {
  if (value === undefined || !value.trim()) return fallback;
  if (!/^\d+$/.test(value.trim())) throw new Error(`INVALID_${label}`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1 || result > max)
    throw new Error(`INVALID_${label}`);
  return result;
}

export function validatePostgresUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("INVALID_DATABASE_URL");
  }
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.pathname.length < 2
  )
    throw new Error("INVALID_DATABASE_URL");
}

/** 不拼接 DSN，密码中的 @/#/:/% 与首尾空格原样传给 pg。 */
export function readMemoryDatabaseOptions(
  env: NodeJS.ProcessEnv = process.env,
): PgMemoryDatabaseOptions {
  const shared = {
    maxConnections: integer(env.DB_POOL_MAX, 10, 100, "DB_POOL_MAX"),
    queryTimeoutMs: integer(env.DB_QUERY_TIMEOUT_MS, 15_000, 300_000, "DB_QUERY_TIMEOUT_MS"),
  };
  const url = env.DATABASE_URL?.trim();
  if (url) {
    validatePostgresUrl(url);
    return { ...shared, connectionString: url };
  }
  const missing = ["DB_HOST", "DB_NAME", "DB_USER"].filter((name) => !env[name]?.trim());
  if (missing.length) throw new Error(`DATABASE_CONFIG_INCOMPLETE: ${missing.join(", ")}`);
  const sslMode = env.DB_SSLMODE?.trim();
  if (sslMode && !["disable", "require", "verify-full"].includes(sslMode))
    throw new Error("INVALID_DB_SSLMODE");
  return {
    ...shared,
    host: env.DB_HOST!.trim(),
    port: integer(env.DB_PORT, 5432, 65535, "DB_PORT"),
    database: env.DB_NAME!.trim(),
    user: env.DB_USER!.trim(),
    password: env.DB_PASSWORD ?? "",
    ...(sslMode ? { ssl: sslMode !== "disable" } : {}),
  };
}

/** 集成测试只允许显式的专用测试库，绝不回退到 DATABASE_URL 或 DB_NAME。 */
export function readTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env.TEST_POSTGRES_URL?.trim();
  if (!url) throw new Error("TEST_POSTGRES_URL_REQUIRED");
  validatePostgresUrl(url);
  const parsed = new URL(url);
  // pg accepts query parameters that can override the database in the URL path.
  if (parsed.searchParams.has("database") || parsed.searchParams.has("dbname"))
    throw new Error("TEST_POSTGRES_DATABASE_OVERRIDE_NOT_ALLOWED");
  let name: string;
  try {
    name = decodeURIComponent(parsed.pathname.slice(1));
  } catch {
    throw new Error("INVALID_TEST_DATABASE_NAME");
  }
  if (!name.endsWith("_test") || name.includes("/"))
    throw new Error("TEST_POSTGRES_DATABASE_MUST_END_WITH_TEST");
  return url;
}

/** Explicit test target; a named test database shares credentials, never the application DB name. */
export function readTestDatabaseOptions(
  env: NodeJS.ProcessEnv = process.env,
): PgMemoryDatabaseOptions {
  if (env.TEST_POSTGRES_URL?.trim()) return { connectionString: readTestDatabaseUrl(env) };
  const database = env.TEST_DB_NAME?.trim();
  if (!database)
    throw new Error("TEST_DATABASE_CONFIG_REQUIRED: set TEST_POSTGRES_URL or TEST_DB_NAME");
  if (
    !database.endsWith("_test") ||
    database.includes("/") ||
    database.includes("\0") ||
    Buffer.byteLength(database, "utf8") > 63
  )
    throw new Error("TEST_POSTGRES_DATABASE_MUST_END_WITH_TEST");
  const options = readMemoryDatabaseOptions(env);
  if (!options.connectionString) {
    if (options.database === database)
      throw new Error("TEST_DATABASE_MUST_DIFFER_FROM_APPLICATION_DATABASE");
    return { ...options, database };
  }
  const url = new URL(options.connectionString);
  if (url.searchParams.has("database") || url.searchParams.has("dbname"))
    throw new Error("TEST_POSTGRES_DATABASE_OVERRIDE_NOT_ALLOWED");
  let applicationDatabase: string;
  try {
    applicationDatabase = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error("INVALID_DATABASE_URL");
  }
  if (applicationDatabase === database)
    throw new Error("TEST_DATABASE_MUST_DIFFER_FROM_APPLICATION_DATABASE");
  url.pathname = `/${encodeURIComponent(database)}`;
  return {
    ...options,
    connectionString: readTestDatabaseUrl({ TEST_POSTGRES_URL: url.toString() }),
  };
}
