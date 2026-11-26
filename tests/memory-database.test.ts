import type { PoolConfig } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";

const driver = vi.hoisted(() => ({
  construct: vi.fn<(options: PoolConfig) => void>(),
  query: vi.fn(),
  connect: vi.fn(),
  end: vi.fn<() => Promise<void>>(),
  onError: undefined as ((error: Error) => void) | undefined,
}));
vi.mock("pg", () => ({
  default: {
    Pool: class {
      constructor(options: PoolConfig) {
        driver.construct(options);
      }
      query = driver.query;
      connect = driver.connect;
      end = driver.end;
      on(_event: string, handler: (error: Error) => void) {
        driver.onError = handler;
      }
    },
  },
}));

const connectionString = "postgresql://fixture:secret@database.example.test/silverlife";
beforeEach(() => {
  vi.resetAllMocks();
  driver.onError = undefined;
  driver.end.mockResolvedValue();
});

describe("PostgreSQL memory driver boundary (no network)", () => {
  it.each([0, 1, 2, 3, 4])(
    "migrates schema version %s to v4 without recreating existing M1/M2/M3 tables",
    async (initial) => {
      let version = initial;
      const client = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          if (sql.startsWith("SELECT version FROM silverlife_schema_migrations"))
            return { rows: version ? [{ version }] : [] };
          if (sql.startsWith("INSERT INTO silverlife_schema_migrations"))
            version = Number(params![0]);
          if (sql.includes("AS schema_name FROM pg_extension"))
            return { rows: [{ schema_name: "public" }] };
          return { rows: [] };
        }),
        release: vi.fn(),
      };
      driver.connect.mockResolvedValue(client);
      const db = new PgMemoryDatabase({ connectionString });
      await db.migrate();
      expect(version).toBe(4);
      const sql = client.query.mock.calls.map((call) => call[0]);
      expect(sql.filter((text) => text.includes("CREATE TABLE users"))).toHaveLength(
        initial === 0 ? 1 : 0,
      );
      expect(
        sql.filter((text) => text.includes("CREATE TABLE agent_context_snapshots")),
      ).toHaveLength(initial < 2 ? 1 : 0);
      expect(sql.filter((text) => text.includes("CREATE TABLE user_profile_facts"))).toHaveLength(
        initial < 3 ? 1 : 0,
      );
      expect(
        sql.filter((text) => text.includes("CREATE INDEX ix_m4_conversation_content_trgm")),
      ).toHaveLength(initial < 4 ? 1 : 0);
      const writes = client.query.mock.calls.filter((call) =>
        call[0].startsWith("INSERT INTO silverlife_schema_migrations"),
      );
      expect(writes.map((call) => call[1]![0])).toEqual(
        [1, 2, 3, 4].filter((version) => version > initial),
      );
      // Four versioned migrations plus the additive attachment migration.
      expect(sql.filter((text) => text.includes("pg_advisory_xact_lock"))).toHaveLength(5);
      expect(
        sql.filter((text) => text.includes("CREATE TABLE IF NOT EXISTS conversation_images")),
      ).toHaveLength(1);
      expect(
        sql.find((text) => text.includes("CREATE TABLE IF NOT EXISTS conversation_images")),
      ).toContain("FOREIGN KEY (session_id,turn_id)");
      await db.close();
    },
  );

  it("rejects a future schema before creating or upgrading application tables", async () => {
    const client = {
      query: vi.fn(async (sql: string) => ({
        rows: sql.startsWith("SELECT version") ? [{ version: 5 }] : [],
      })),
      release: vi.fn(),
    };
    driver.connect.mockResolvedValue(client);
    const db = new PgMemoryDatabase({ connectionString });
    await expect(db.migrate()).rejects.toThrow("MEMORY_SCHEMA_TOO_NEW");
    expect(client.query.mock.calls.some((call) => call[0].includes("CREATE TABLE users"))).toBe(
      false,
    );
    expect(client.query.mock.calls.map((call) => call[0])).toContain("ROLLBACK");
    await db.close();
  });

  it("applies pool and query deadlines while preserving split credentials", async () => {
    const password = " fixture@#:/%password ";
    const db = new PgMemoryDatabase(
      readMemoryDatabaseOptions({
        DB_HOST: "database.example.test",
        DB_PORT: "5433",
        DB_USER: "fixture",
        DB_NAME: "silverlife",
        DB_PASSWORD: password,
        DB_POOL_MAX: "4",
        DB_QUERY_TIMEOUT_MS: "20000",
        DB_SSLMODE: "verify-full",
      }),
    );
    expect(driver.construct.mock.calls[0][0]).toMatchObject({
      host: "database.example.test",
      port: 5433,
      user: "fixture",
      database: "silverlife",
      password,
      ssl: true,
      max: 4,
      connectionTimeoutMillis: 5000,
      statement_timeout: 20_000,
      query_timeout: 21_000,
    });
    const params = Object.freeze(["user's input"]);
    driver.query.mockResolvedValue({ rows: [{ connected: 1 }] });
    await expect(db.query("SELECT $1", params)).resolves.toEqual({ rows: [{ connected: 1 }] });
    expect(driver.query).toHaveBeenCalledWith("SELECT $1", ["user's input"]);
    await db.close();
  });

  it("preserves an explicitly empty password without native environment fallback", async () => {
    const db = new PgMemoryDatabase({
      host: "host",
      database: "app",
      user: "fixture",
      password: "",
    });
    const password = driver.construct.mock.calls[0][0].password;
    expect(typeof password).toBe("function");
    if (typeof password !== "function") throw new Error("Expected password callback");
    expect(await password()).toBe("");
    await db.close();
  });

  it("passes the trusted test schema startup setting through to the driver", async () => {
    const db = new PgMemoryDatabase({
      host: "host",
      database: "silverlife_test",
      user: "fixture",
      options: "-c search_path=m2_upgrade_fixture",
    });
    expect(driver.construct.mock.calls[0][0].options).toBe("-c search_path=m2_upgrade_fixture");
    await db.close();
  });

  it("uses one transaction client and commits once", async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
    driver.connect.mockResolvedValue(client);
    const db = new PgMemoryDatabase({ connectionString });
    await expect(
      db.transaction(async (tx) => {
        expect(tx).toBe(client);
        await tx.query("INSERT INTO fixture VALUES ($1)", ["payload"]);
        return 42;
      }),
    ).resolves.toBe(42);
    expect(client.query.mock.calls.map((call) => call[0])).toEqual([
      "BEGIN",
      "INSERT INTO fixture VALUES ($1)",
      "COMMIT",
    ]);
    expect(driver.query).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledExactlyOnceWith(false);
    await db.close();
  });

  it.each([false, true])(
    "preserves the original failure when rollback fails=%s and never replays the body",
    async (rollbackFails) => {
      const original = new Error("BUSINESS_FAILED");
      const client = {
        query: vi.fn(async (sql: string) => {
          if (sql === "ROLLBACK" && rollbackFails) throw new Error("CONNECTION_LOST");
          return { rows: [] };
        }),
        release: vi.fn(),
      };
      driver.connect.mockResolvedValue(client);
      const db = new PgMemoryDatabase({ connectionString });
      const body = vi.fn(async () => {
        throw original;
      });
      await expect(db.transaction(body)).rejects.toBe(original);
      expect(body).toHaveBeenCalledTimes(1);
      expect(client.query.mock.calls.map((call) => call[0])).toEqual(["BEGIN", "ROLLBACK"]);
      expect(client.release).toHaveBeenCalledExactlyOnceWith(rollbackFails);
      await db.close();
    },
  );

  it("destroys a client that fails to begin without executing the body", async () => {
    const client = {
      query: vi.fn().mockRejectedValue(new Error("BEGIN_FAILED")),
      release: vi.fn(),
    };
    driver.connect.mockResolvedValue(client);
    const db = new PgMemoryDatabase({ connectionString });
    const body = vi.fn();
    await expect(db.transaction(body)).rejects.toThrow("BEGIN_FAILED");
    expect(body).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
    await db.close();
  });

  it("does not replay business writes after an uncertain commit", async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql === "COMMIT") throw new Error("COMMIT_CONNECTION_LOST");
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    driver.connect.mockResolvedValue(client);
    const db = new PgMemoryDatabase({ connectionString });
    const body = vi.fn(async () => "saved");
    await expect(db.transaction(body)).rejects.toThrow("COMMIT_CONNECTION_LOST");
    expect(body).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls.map((call) => call[0])).toEqual(["BEGIN", "COMMIT", "ROLLBACK"]);
    await db.close();
  });

  it("isolates diagnostic errors and closes the pool only once", async () => {
    const onPoolError = vi.fn(() => {
      throw new Error("LOGGER_FAILED");
    });
    const db = new PgMemoryDatabase({ connectionString, onPoolError });
    expect(() => driver.onError!(new Error("IDLE_CLIENT_DISCONNECTED"))).not.toThrow();
    expect(onPoolError).toHaveBeenCalledTimes(1);
    const first = db.close();
    expect(db.close()).toBe(first);
    await first;
    expect(driver.end).toHaveBeenCalledTimes(1);
  });
});
