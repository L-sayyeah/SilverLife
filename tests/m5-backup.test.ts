import { afterEach, expect, test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  archiveHash,
  assertEmptyRestoreTarget,
  postgresToolEnvironment,
  readRestoreDatabaseOptions,
  RESTORE_ACK,
  runPostgresTool,
  verifyArchive,
} from "../scripts/memory-backup-support.ts";
import type { PgMemoryDatabase } from "../src/memory/persistence/database.ts";

const temporary: string[] = [];
afterEach(async () => {
  for (const dir of temporary.splice(0)) {
    const resolved = path.resolve(dir);
    if (
      path.dirname(resolved) !== path.resolve(tmpdir()) ||
      !path.basename(resolved).startsWith("silverlife-m5-test-")
    )
      throw new Error("INVALID_TEST_CLEANUP_PATH");
    await rm(resolved, { recursive: true, force: true });
  }
});

const split = {
  DB_HOST: "remote.example.test",
  DB_NAME: "silverlife",
  DB_USER: "fixture",
  DB_PASSWORD: " fixture@#:/% ",
  DB_PORT: "5433",
};

test("M5 backup: preserves remote split credentials without propagating unrelated secrets or PG target overrides", () => {
  const env = postgresToolEnvironment(
    {
      host: split.DB_HOST,
      database: split.DB_NAME,
      user: split.DB_USER,
      port: 5433,
      password: split.DB_PASSWORD,
      ssl: false,
    },
    {
      PATH: "fixture-path",
      LLM_API_KEY: "fixture-model-key",
      PGHOSTADDR: "wrong-address",
      PGSERVICE: "wrong-service",
      PGPASSWORD: "wrong-password",
    },
  );
  expect(env).toMatchObject({
    PGHOST: "remote.example.test",
    PGPORT: "5433",
    PGDATABASE: "silverlife",
    PGUSER: "fixture",
    PGPASSWORD: split.DB_PASSWORD,
    PGSSLMODE: "disable",
  });
  assert.equal(env.PGHOSTADDR, undefined);
  assert.equal(env.PGSERVICE, undefined);
  assert.equal(env.LLM_API_KEY, undefined);
  assert.equal(
    postgresToolEnvironment({ host: "h", user: "u", database: "d", password: "", ssl: false })
      .PGPASSWORD,
    "",
  );
});

test("M5 backup: URL target and encoded password use the application pg parser", () => {
  const env = postgresToolEnvironment({
    connectionString:
      "postgresql://fixture:p%40%23%2F%25@remote.example.test:5434/database?sslmode=disable",
  });
  expect(env).toMatchObject({
    PGHOST: "remote.example.test",
    PGPORT: "5434",
    PGDATABASE: "database",
    PGUSER: "fixture",
    PGPASSWORD: "p@#/%",
    PGSSLMODE: "disable",
  });
});

test("M5 restore: acknowledgement and a distinct explicit restore database are required", () => {
  const env = {
    ...split,
    M5_RESTORE_ACK: RESTORE_ACK,
    MEMORY_RESTORE_DB_NAME: "silverlife_restore_test",
    TEST_POSTGRES_URL: "postgresql://wrong:secret@wrong.example.test/other_test",
  };
  expect(readRestoreDatabaseOptions(env)).toMatchObject({
    host: split.DB_HOST,
    database: "silverlife_restore_test",
    password: split.DB_PASSWORD,
  });
  for (const name of [
    "silverlife",
    "silverlife_test",
    "../silverlife_restore_test",
    "a".repeat(64) + "_restore_test",
    "postgresql://host/x_restore_test",
  ])
    assert.throws(
      () => readRestoreDatabaseOptions({ ...env, MEMORY_RESTORE_DB_NAME: name }),
      /RESTORE_DATABASE/,
    );
  assert.throws(
    () => readRestoreDatabaseOptions({ ...env, M5_RESTORE_ACK: "" }),
    /RESTORE_ACK_REQUIRED/,
  );
  assert.throws(
    () => readRestoreDatabaseOptions({ ...env, DB_NAME: env.MEMORY_RESTORE_DB_NAME }),
    /MUST_DIFFER/,
  );
  assert.throws(
    () =>
      readRestoreDatabaseOptions({
        ...env,
        DATABASE_URL: "postgresql://u:p@host/db?database=production",
      }),
    /OVERRIDE_NOT_ALLOWED/,
  );
});

test("M5 restore: URL mode selects the restore database on the same configured remote server", () => {
  const options = readRestoreDatabaseOptions({
    DATABASE_URL: "postgresql://fixture:secret@remote.example.test:5433/silverlife?sslmode=disable",
    MEMORY_RESTORE_DB_NAME: "silverlife_restore_test",
    M5_RESTORE_ACK: RESTORE_ACK,
  });
  const env = postgresToolEnvironment(options);
  assert.equal(env.PGDATABASE, "silverlife_restore_test");
  assert.equal(env.PGHOST, "remote.example.test");
});

test("M5 restore: verifies exactly this archive and rejects tampering or a different manifest target", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "silverlife-m5-test-"));
  temporary.push(dir);
  const file = path.join(dir, "fixture.dump");
  await writeFile(file, "synthetic archive");
  await writeFile(file + ".sha256", `${await archiveHash(file)}  fixture.dump\n`);
  await verifyArchive(file);
  const original = await readFile(file + ".sha256", "utf8");
  await writeFile(file + ".sha256", original.replace("fixture.dump", "other.dump"));
  await assert.rejects(verifyArchive(file), /BACKUP_CHECKSUM_MISMATCH/);
  await writeFile(file + ".sha256", original);
  await writeFile(file, "tampered archive");
  await assert.rejects(verifyArchive(file), /BACKUP_CHECKSUM_MISMATCH/);
});

test("M5 restore: never accepts a different or occupied live target", async () => {
  const db = (name: string, occupied: boolean) =>
    ({ query: async () => ({ rows: [{ name, occupied }] }) }) as unknown as PgMemoryDatabase;
  await assertEmptyRestoreTarget(db("x_restore_test", false), "x_restore_test");
  await assert.rejects(
    assertEmptyRestoreTarget(db("live", false), "x_restore_test"),
    /RESTORE_TARGET_MISMATCH/,
  );
  await assert.rejects(
    assertEmptyRestoreTarget(db("x_restore_test", true), "x_restore_test"),
    /RESTORE_TARGET_NOT_EMPTY/,
  );
});

test("M5 backup: missing client tools reject with a fixed error and clear the command deadline", async () => {
  await assert.rejects(
    runPostgresTool(
      "pg_dump",
      ["--version"],
      {},
      path.join(tmpdir(), "silverlife-m5-no-binaries", "not-present"),
    ),
    /POSTGRES_CLIENT_TOOLS_REQUIRED/,
  );
});
