import pg, {
  type Pool,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from "pg";
import { migrateM1 } from "./migrations.js";
import { migrateM2 } from "./migrations-m2.ts";
import { migrateM3 } from "./migrations-m3.ts";
import { migrateM4 } from "./migrations-m4.ts";

export interface PgMemoryDatabaseOptions extends Pick<
  PoolConfig,
  "connectionString" | "host" | "port" | "database" | "user" | "password" | "ssl" | "options"
> {
  maxConnections?: number;
  queryTimeoutMs?: number;
  applicationName?: string;
  /** Called for errors on idle pooled clients; do not log full DSN or message payloads. */
  onPoolError?: (error: Error) => void;
}

/** 一个进程一个 Pool；事务里的所有 SQL 必须使用同一个 PoolClient。 */
export class PgMemoryDatabase {
  private readonly pool: Pool;
  private closing?: Promise<void>;

  constructor(options: PgMemoryDatabaseOptions) {
    if (
      !options.connectionString?.trim() &&
      !(options.host?.trim() && options.database?.trim() && options.user?.trim())
    )
      throw new Error("DATABASE_CONFIG_REQUIRED");
    const max = options.maxConnections ?? 10;
    if (!Number.isSafeInteger(max) || max < 1 || max > 100) throw new Error("INVALID_POOL_SIZE");
    const queryTimeout = options.queryTimeoutMs ?? 15_000;
    if (!Number.isSafeInteger(queryTimeout) || queryTimeout < 1 || queryTimeout > 300_000)
      throw new Error("INVALID_QUERY_TIMEOUT");
    const { connectionString, host, port, database, user, password, ssl } = options;
    this.pool = new pg.Pool({
      connectionString,
      host,
      port,
      database,
      user,
      // An explicit empty password must not fall back to the driver's PGPASSWORD.
      password: password === "" ? () => "" : password,
      ssl,
      options: options.options,
      max,
      application_name: options.applicationName ?? "silverlife-memory",
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
      statement_timeout: queryTimeout,
      query_timeout: queryTimeout + 1000,
    });
    // `pg` emits an error event for disconnected idle clients.
    // Registering a listener avoids an unhandled EventEmitter error crashing the process.
    this.pool.on("error", (error: Error) => {
      try {
        if (options.onPoolError) options.onPoolError(error);
        else console.error("POSTGRES_IDLE_CLIENT_ERROR");
      } catch {
        /* 诊断失败不触发重连或改变事务结果。 */
      }
    });
  }

  /** 启动时显式调用，迁移失败则不对外提供请求。 */
  async migrate(): Promise<void> {
    await migrateM1(this);
    await migrateM2(this);
    await migrateM3(this);
    await migrateM4(this);
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(sql, [...params]);
  }

  async transaction<T>(body: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    let began = false;
    try {
      await client.query("BEGIN");
      began = true;
      const result = await body(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      if (began) {
        try {
          await client.query("ROLLBACK");
        } catch {
          broken = true; /* preserve original error */
        }
      } else broken = true;
      throw error;
    } finally {
      client.release(broken);
    }
  }

  close(): Promise<void> {
    return (this.closing ??= this.pool.end());
  }
}
