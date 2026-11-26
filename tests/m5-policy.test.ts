import { test, expect, vi } from "vitest";
import assert from "node:assert/strict";
import {
  MemoryReliabilityError,
  requireBatchSize,
  requireRetentionPolicy,
  trustedOwner,
} from "../src/memory/reliability/policy.js";
import { PgMemoryMaintenance } from "../src/memory/reliability/maintenance.ts";
import { PgMemoryExporter } from "../src/memory/reliability/export.ts";
import type { PgMemoryDatabase } from "../src/memory/persistence/database.ts";

test("M5: only caller's trusted principal is accepted", () => {
  assert.equal(trustedOwner({ userId: "user-1" }), "user-1");
  assert.throws(() => trustedOwner({ userId: "../bad" }), /INVALID_USER_ID/);
  assert.throws(() => trustedOwner(null as never), MemoryReliabilityError);
});

test("M5: invalid inputs fail before any database call", async () => {
  const query = vi.fn();
  const transaction = vi.fn();
  const db = { query, transaction } as unknown as PgMemoryDatabase;
  const maintenance = new PgMemoryMaintenance(db);
  await assert.rejects(maintenance.purgeMyAccount({ userId: "../bad" }));
  await assert.rejects(new PgMemoryExporter(db).exportMyData(null as never));
  await assert.rejects(maintenance.pruneArchivedSessions({ userId: "u1" }, { days: 0 }));
  await assert.rejects(maintenance.interruptExpiredTurns(501));
  await assert.rejects(maintenance.purgeExpiredProfiles(0));
  expect(query).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
});

test("M5: owner identity is read once and malformed policies reject", () => {
  let calls = 0;
  assert.equal(
    trustedOwner({
      get userId() {
        calls++;
        return calls === 1 ? "u1" : "u2";
      },
    }),
    "u1",
  );
  assert.equal(calls, 1);
  assert.throws(() => requireRetentionPolicy(null as never), MemoryReliabilityError);
  for (const limit of [0, 501, Number.POSITIVE_INFINITY])
    assert.throws(() => requireRetentionPolicy({ days: 90, limit }), MemoryReliabilityError);
});

test.each([
  ["FROM sessions WHERE user_id", 501],
  ["FROM conversation_turns t", 2001],
  ["FROM conversation_messages m", 4001],
  ["FROM user_profile_facts", 1001],
  ["FROM user_profile_suppressions", 1001],
  ["FROM user_profile_audit", 5001],
] as const)("M5: export quota rejects %s without a partial result", async (table, count) => {
  const query = vi.fn(async (sql: string) => ({
    rows:
      sql === "SELECT 1 FROM users WHERE id=$1"
        ? [{}]
        : sql.includes("SUM(octet_length(i.data))")
          ? [{ bytes: "0" }]
          : sql.includes(table)
            ? Array.from({ length: count }, () => ({}))
            : [],
  }));
  const db = {
    transaction: async (body: (tx: unknown) => Promise<unknown>) => body({ query }),
  } as unknown as PgMemoryDatabase;
  await assert.rejects(
    new PgMemoryExporter(db).exportMyData({ userId: "u1" }),
    /MEMORY_EXPORT_TOO_LARGE/,
  );
});
test("M5: excessive image bytes fail before loading binary rows or producing a partial export", async () => {
  const query = vi.fn(async (sql: string) => ({
    rows:
      sql === "SELECT 1 FROM users WHERE id=$1"
        ? [{}]
        : sql.includes("SUM(octet_length(i.data))")
          ? [{ bytes: String(16 * 1024 * 1024 + 1) }]
          : [],
  }));
  const db = {
    transaction: async (body: (tx: unknown) => Promise<unknown>) => body({ query }),
  } as unknown as PgMemoryDatabase;
  await assert.rejects(
    new PgMemoryExporter(db).exportMyData({ userId: "u1" }),
    /MEMORY_EXPORT_TOO_LARGE/,
  );
  expect(query.mock.calls.some(([sql]) => sql.includes("SELECT i.*"))).toBe(false);
});
test("M5: retention/maintenance limits must be explicit and bounded", () => {
  for (const days of [0, -1, 1.5, Number.NaN, 100000])
    assert.throws(() => requireRetentionPolicy({ days, limit: 10 }), MemoryReliabilityError);
  for (const limit of [0, -1, 1.2, 1000])
    assert.throws(() => requireBatchSize(limit), MemoryReliabilityError);
  requireRetentionPolicy({ days: 30, limit: 100 });
  assert.equal(requireBatchSize(500), 500);
});
