import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readMemoryDatabaseOptions,
  readTestDatabaseUrl,
  readTestDatabaseOptions,
} from "../src/memory/persistence/config.ts";
import { traceMetadata, traceSecrets } from "../src/observability/metadata.ts";
import { redactSecrets } from "../src/eval/reporter.ts";

const fields = {
  DB_HOST: "database.example.test",
  DB_NAME: "silverlife",
  DB_USER: "silverlife_app",
  DB_PASSWORD: "  fixture@#:/% password  ",
};
afterEach(() => vi.unstubAllEnvs());

describe("PostgreSQL memory environment configuration", () => {
  it("passes split credentials without constructing a URL or changing the password", () => {
    expect(readMemoryDatabaseOptions(fields)).toEqual({
      host: fields.DB_HOST,
      port: 5432,
      database: fields.DB_NAME,
      user: fields.DB_USER,
      password: fields.DB_PASSWORD,
      maxConnections: 10,
      queryTimeoutMs: 15_000,
    });
    expect(readMemoryDatabaseOptions({ ...fields, DB_PASSWORD: "" }).password).toBe("");
  });

  it("prioritizes DATABASE_URL and ignores unused split connection fields", () => {
    const connectionString = "postgresql://fixture:secret@database.example.test/silverlife";
    expect(
      readMemoryDatabaseOptions({
        DATABASE_URL: ` ${connectionString} `,
        DB_PORT: "invalid",
        DB_SSLMODE: "invalid",
        DB_POOL_MAX: "4",
        DB_QUERY_TIMEOUT_MS: "20000",
      }),
    ).toEqual({ connectionString, maxConnections: 4, queryTimeoutMs: 20_000 });
    expect(readMemoryDatabaseOptions({ ...fields, DATABASE_URL: "" }).host).toBe(fields.DB_HOST);
  });

  it.each(["0", "-1", "65536", "1e3", "5.5", "five"])("rejects invalid DB_PORT %s", (port) => {
    expect(() => readMemoryDatabaseOptions({ ...fields, DB_PORT: port })).toThrow(
      "INVALID_DB_PORT",
    );
  });

  it.each([
    ["DB_POOL_MAX", "101"],
    ["DB_QUERY_TIMEOUT_MS", "300001"],
    ["DB_POOL_MAX", "0"],
    ["DB_QUERY_TIMEOUT_MS", "0"],
  ])("rejects invalid %s=%s before connecting", (key, value) => {
    expect(() => readMemoryDatabaseOptions({ ...fields, [key]: value })).toThrow(`INVALID_${key}`);
  });

  it("reports missing field names without including credentials", () => {
    expect(() => readMemoryDatabaseOptions({ DB_PASSWORD: fields.DB_PASSWORD })).toThrow(
      "DATABASE_CONFIG_INCOMPLETE: DB_HOST, DB_NAME, DB_USER",
    );
  });

  it.each([
    "https://private.example.test/db",
    "postgresql://fixture:private@host",
    "private-value",
  ])("rejects malformed URLs using a fixed error", (url) => {
    expect(() => readMemoryDatabaseOptions({ DATABASE_URL: url })).toThrow(
      /^INVALID_DATABASE_URL$/,
    );
  });

  it("uses explicit verified TLS modes and rejects unknown modes", () => {
    expect(readMemoryDatabaseOptions({ ...fields, DB_SSLMODE: "disable" }).ssl).toBe(false);
    expect(readMemoryDatabaseOptions({ ...fields, DB_SSLMODE: "require" }).ssl).toBe(true);
    expect(readMemoryDatabaseOptions({ ...fields, DB_SSLMODE: "verify-full" }).ssl).toBe(true);
    expect(() => readMemoryDatabaseOptions({ ...fields, DB_SSLMODE: "no-verify" })).toThrow(
      "INVALID_DB_SSLMODE",
    );
  });

  it("requires a separate integration database and never falls back to application configuration", () => {
    expect(() => readTestDatabaseUrl({ ...fields, DATABASE_URL: "postgres://host/app" })).toThrow(
      "TEST_POSTGRES_URL_REQUIRED",
    );
    expect(() => readTestDatabaseUrl({ TEST_POSTGRES_URL: "postgres://host/app" })).toThrow(
      "TEST_POSTGRES_DATABASE_MUST_END_WITH_TEST",
    );
    const url =
      "postgresql://fixture:secret@database.example.test/silverlife_test?sslmode=verify-full";
    expect(readTestDatabaseUrl({ TEST_POSTGRES_URL: url })).toBe(url);
  });

  it.each([
    "postgres://host/silverlife_test?database=app",
    "postgres://host/silverlife_test?dbname=app",
    "postgres://host/app%2Fsilverlife_test",
    "postgres://host/silverlife%ZZ_test",
  ])("rejects integration database overrides or ambiguous names", (url) => {
    expect(() => readTestDatabaseUrl({ TEST_POSTGRES_URL: url })).toThrow();
  });

  it("uses an explicit TEST_DB_NAME with existing split credentials and TLS", () => {
    const options = readTestDatabaseOptions({
      ...fields,
      TEST_DB_NAME: "silverlife_test",
      DB_SSLMODE: "require",
    });
    expect(options).toMatchObject({
      host: fields.DB_HOST,
      user: fields.DB_USER,
      password: fields.DB_PASSWORD,
      database: "silverlife_test",
      port: 5432,
      ssl: true,
    });
    expect(options.connectionString).toBeUndefined();
    expect(
      readTestDatabaseOptions({ ...fields, TEST_DB_NAME: "silverlife_test", DB_PASSWORD: "" })
        .password,
    ).toBe("");
  });
  it("replaces only the URL database when reusing application connection configuration", () => {
    const original =
      "postgresql://fixture:secret%40%23@database.example.test:5433/silverlife?sslmode=verify-full";
    const options = readTestDatabaseOptions({
      DATABASE_URL: original,
      TEST_DB_NAME: "silverlife_test",
    });
    const parsed = new URL(options.connectionString!);
    expect(parsed.pathname).toBe("/silverlife_test");
    expect(parsed.password).toBe("secret%40%23");
    expect(parsed.searchParams.get("sslmode")).toBe("verify-full");
    expect(parsed.port).toBe("5433");
  });
  it("prioritizes a fully independent test URL without requiring application credentials", () => {
    const url = "postgresql://fixture:secret@database.example.test/silverlife_test";
    expect(readTestDatabaseOptions({ TEST_POSTGRES_URL: url, TEST_DB_NAME: "invalid" })).toEqual({
      connectionString: url,
    });
  });
  it("never infers a test database from DB_NAME and rejects sharing the application target", () => {
    expect(() => readTestDatabaseOptions(fields)).toThrow("TEST_DATABASE_CONFIG_REQUIRED");
    expect(() =>
      readTestDatabaseOptions({
        ...fields,
        DB_NAME: "silverlife_test",
        TEST_DB_NAME: "silverlife_test",
      }),
    ).toThrow("TEST_DATABASE_MUST_DIFFER_FROM_APPLICATION_DATABASE");
    expect(() =>
      readTestDatabaseOptions({
        DATABASE_URL: "postgresql://host/silverlife_test",
        TEST_DB_NAME: "silverlife_test",
      }),
    ).toThrow("TEST_DATABASE_MUST_DIFFER_FROM_APPLICATION_DATABASE");
  });
  it.each(["silverlife", "nested/silverlife_test", "a".repeat(64) + "_test"])(
    "rejects unsafe test database names %s",
    (name) => {
      expect(() => readTestDatabaseOptions({ ...fields, TEST_DB_NAME: name })).toThrow();
    },
  );
  it("rejects URL database overrides when deriving a named test connection", () => {
    expect(() =>
      readTestDatabaseOptions({
        DATABASE_URL: "postgresql://host/app?database=real",
        TEST_DB_NAME: "silverlife_test",
      }),
    ).toThrow("TEST_POSTGRES_DATABASE_OVERRIDE_NOT_ALLOWED");
  });
});

describe("database credentials in diagnostics", () => {
  it("hashes identifiers containing database secrets and redacts report text", () => {
    const secrets = {
      DATABASE_URL: "postgresql://fixture:fixture-secret@database.example.test/silverlife",
      TEST_POSTGRES_URL: "postgresql://fixture:test-secret@database.example.test/silverlife_test",
      DB_PASSWORD: 'fixture@password"value',
      PGPASSWORD: "fixture-native-password",
    };
    for (const [key, value] of Object.entries(secrets)) vi.stubEnv(key, value);
    expect(traceSecrets(secrets)).toEqual(Object.values(secrets));
    expect(
      traceMetadata(
        { type: "run_started", runId: `run-${secrets.PGPASSWORD}` },
        traceSecrets(secrets),
      ).runId,
    ).toMatch(/^id-/);
    const variants = Object.values(secrets).flatMap((secret) => [
      secret,
      encodeURIComponent(secret),
      JSON.stringify(secret).slice(1, -1),
    ]);
    const redacted = redactSecrets(variants.join("\n"));
    for (const secret of variants) expect(redacted).not.toContain(secret);
    expect(redacted).toContain("[REDACTED]");
  });
});
