import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MemoryReliabilityError } from "../../src/memory/reliability/policy.ts";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../../src/memory/persistence/conversation-store.ts";
import { PgUserProfileStore } from "../../src/memory/profile/store.ts";
import { PgCrossSessionMemoryRetriever } from "../../src/memory/retrieval/retriever.ts";
import { PgMemoryMaintenance } from "../../src/memory/reliability/maintenance.ts";
import { PgMemoryExporter } from "../../src/memory/reliability/export.ts";
import { PgMemoryIntegrityInspector } from "../../src/memory/reliability/integrity.ts";
import { PgAgentContextStore } from "../../src/memory/persistence/context-store.ts";
import { prepareAgentContext } from "../../src/memory/context/types.ts";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { assertEmptyRestoreTarget } from "../../scripts/memory-backup-support.ts";

loadProjectEnv();
const databaseOptions = readTestDatabaseOptions();
const skip = false;
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture() {
  const db = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 5 });
  const a = { userId: `m5a_${randomUUID()}` };
  const b = { userId: `m5b_${randomUUID()}` };
  let migrated = false;
  try {
    await db.migrate();
    migrated = true;
    const sessions = new PgSessionRepository(db);
    const turns = new PgConversationStore(db, sessions, { leaseSeconds: 30 });
    const profiles = new PgUserProfileStore(db);
    const maintenance = new PgMemoryMaintenance(db);
    const exporter = new PgMemoryExporter(db);
    const inspector = new PgMemoryIntegrityInspector(db);
    const retrieval = new PgCrossSessionMemoryRetriever(db, profiles);
    await sessions.registerUser(a.userId);
    await sessions.registerUser(b.userId);
    const sa = await sessions.create(a, "A private session");
    const sb = await sessions.create(b, "B private session");
    async function complete(p: typeof a, sid: string, id: string, message: string) {
      await turns.startTurn(p, sid, { requestId: id, input: message });
      await turns.finishTurn(p, sid, { requestId: id, status: "completed", output: "ack" });
    }
    return {
      db,
      sessions,
      turns,
      profiles,
      maintenance,
      exporter,
      inspector,
      retrieval,
      a,
      b,
      sa,
      sb,
      complete,
      async close() {
        try {
          await db.query("DELETE FROM users WHERE id=$1 OR id=$2", [a.userId, b.userId]);
        } finally {
          await db.close();
        }
      },
    };
  } catch (error) {
    try {
      if (migrated) await db.query("DELETE FROM users WHERE id=$1 OR id=$2", [a.userId, b.userId]);
    } finally {
      await db.close();
    }
    throw error;
  }
}
async function run(body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture();
  try {
    await body(f);
  } finally {
    await f.close();
  }
}

test("M5-PG: account purge cascades all own data without crossing users", { skip }, async () =>
  run(async (f) => {
    await f.complete(f.a, f.sa.id, "a1", "A secret preference");
    await f.complete(f.b, f.sb.id, "b1", "B secret preference");
    await f.profiles.put(f.a, {
      category: "food",
      key: "taste",
      text: "清淡",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    await f.profiles.put(f.b, {
      category: "food",
      key: "taste",
      text: "麻辣",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const receipt = await f.maintenance.purgeMyAccount(f.a);
    assert.equal(receipt.deletedSessions, 1);
    assert.equal(receipt.deletedMessages, 2);
    assert.equal(receipt.deletedProfiles, 1);
    assert.equal(
      (await f.db.query("SELECT 1 FROM users WHERE id=$1", [f.a.userId])).rows.length,
      0,
    );
    assert.equal(
      (await f.db.query("SELECT 1 FROM user_profile_suppressions WHERE user_id=$1", [f.a.userId]))
        .rows.length,
      0,
    );
    assert.equal(
      (await f.db.query("SELECT 1 FROM user_profile_audit WHERE user_id=$1", [f.a.userId])).rows
        .length,
      0,
    );
    assert.equal((await f.profiles.get(f.b, { category: "food", key: "taste" }))?.text, "麻辣");
    assert.equal((await f.retrieval.search(f.b, "secret")).history.length, 1);
  }),
);

test("M5-PG: purge refuses active pending requests", { skip }, async () =>
  run(async (f) => {
    await f.turns.startTurn(f.a, f.sa.id, { requestId: "pending1", input: "send an email" });
    await assert.rejects(
      f.maintenance.purgeMyAccount(f.a),
      (e: unknown) => e instanceof MemoryReliabilityError && e.code === "ACCOUNT_HAS_PENDING_TURNS",
    );
    assert.equal((await f.sessions.get(f.a, f.sa.id)).id, f.sa.id);
    await f.turns.finishTurn(f.a, f.sa.id, {
      requestId: "pending1",
      status: "cancelled",
      errorCode: "USER_CANCELLED",
    });
    await f.maintenance.purgeMyAccount(f.a);
  }),
);

test("M5-PG: self export contains only caller data with consistent shape", { skip }, async () =>
  run(async (f) => {
    await f.complete(f.a, f.sa.id, "a1", "A private phrase");
    await f.complete(f.b, f.sb.id, "b1", "B private phrase");
    await f.profiles.put(f.a, {
      category: "communication",
      key: "answer_style",
      text: "请简明",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const data = await f.exporter.exportMyData(f.a);
    assert.equal(data.format, "silverlife-memory-export-v1");
    assert.equal(data.sessions.length, 1);
    assert.equal(data.turns.length, 1);
    assert.equal(data.messages.length, 2);
    assert.equal(data.profiles.length, 1);
    assert.ok(JSON.stringify(data).includes("A private phrase"));
    assert.ok(!JSON.stringify(data).includes("B private phrase"));
    assert.ok(!JSON.stringify(data).includes(f.b.userId));
  }),
);

test("M5-PG: retention removes old archived own sessions only", { skip }, async () =>
  run(async (f) => {
    await f.complete(f.a, f.sa.id, "a1", "older record");
    await f.sessions.setStatus(f.a, f.sa.id, "archived");
    await f.sessions.setStatus(f.b, f.sb.id, "archived");
    await f.db.query(
      "UPDATE sessions SET updated_at=now()-interval '91 days' WHERE id=$1 OR id=$2",
      [f.sa.id, f.sb.id],
    );
    assert.equal(await f.maintenance.pruneArchivedSessions(f.a, { days: 90, limit: 5 }), 1);
    assert.equal(
      (await f.db.query("SELECT 1 FROM sessions WHERE id=$1", [f.sa.id])).rows.length,
      0,
    );
    assert.equal((await f.sessions.get(f.b, f.sb.id)).id, f.sb.id);
  }),
);

test("M5-PG: lease sweep interrupts only expired work and never replays", { skip }, async () =>
  run(async (f) => {
    await f.turns.startTurn(f.a, f.sa.id, { requestId: "leaseA", input: "pending A" });
    await f.turns.startTurn(f.b, f.sb.id, { requestId: "leaseB", input: "pending B" });
    await f.db.query(
      "UPDATE conversation_turns SET lease_expires_at=now()-interval '2 seconds' WHERE session_id=$1",
      [f.sa.id],
    );
    assert.equal(await f.maintenance.interruptExpiredTurns(5), 1);
    assert.equal((await f.turns.getTurn(f.a, f.sa.id, "leaseA"))?.status, "interrupted");
    assert.equal((await f.turns.getTurn(f.b, f.sb.id, "leaseB"))?.status, "pending");
    assert.equal(await f.maintenance.interruptExpiredTurns(5), 0);
  }),
);

test("M5-PG: expired profiles purge without creating forget suppression", { skip }, async () =>
  run(async (f) => {
    await f.profiles.put(f.a, {
      category: "food",
      key: "temp",
      text: "只在今天",
      expectedVersion: 0,
      source: { kind: "user_direct" },
      expiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await f.db.query(
      "UPDATE user_profile_facts SET expires_at=now()-interval '1 day' WHERE user_id=$1",
      [f.a.userId],
    );
    assert.equal(await f.maintenance.purgeExpiredProfiles(10), 1);
    assert.equal(await f.profiles.isSuppressed(f.a, { category: "food", key: "temp" }), false);
  }),
);

test("M5-PG: integrity reports metadata-only findings", { skip }, async () =>
  run(async (f) => {
    await f.complete(f.a, f.sa.id, "good", "hello");
    const initial = await f.inspector.inspect();
    assert.equal(initial.healthy, true);
    await f.db.query(`DELETE FROM conversation_messages WHERE session_id=$1 AND role='assistant'`, [
      f.sa.id,
    ]);
    const report = await f.inspector.inspect();
    assert.equal(report.healthy, false);
    const broken = report.checks.find((x) => x.code === "COMPLETED_MISSING_MESSAGES");
    assert.ok((broken?.count ?? 0) >= 1);
    assert.ok(!JSON.stringify(report).includes("hello"));
  }),
);

test("M5-PG: purge removes M2 snapshots, profile suppressions and audit, and leaves v4 unchanged", async () =>
  run(async (f) => {
    const context = new PgAgentContextStore(f.db, f.sessions);
    await f.turns.startTurn(f.a, f.sa.id, { requestId: "context", input: "input" });
    await f.turns.finishTurn(
      f.a,
      f.sa.id,
      { requestId: "context", status: "completed", output: "reply" },
      {
        contextStore: context,
        contextSnapshot: prepareAgentContext(
          [
            { role: "user", content: "input" },
            { role: "assistant", content: "reply" },
          ],
          {},
          "input",
          "reply",
        ),
      },
    );
    await f.profiles.forget(f.a, { category: "food", key: "suppressed" }, 0);
    const receipt = await f.maintenance.purgeMyAccount(f.a);
    assert.equal(receipt.deletedContexts, 1);
    assert.equal(
      (await f.db.query("SELECT 1 FROM agent_context_snapshots WHERE session_id=$1", [f.sa.id]))
        .rows.length,
      0,
    );
    assert.equal(
      (await f.db.query("SELECT 1 FROM conversation_turns WHERE session_id=$1", [f.sa.id])).rows
        .length,
      0,
    );
    assert.equal(
      (await f.db.query("SELECT 1 FROM user_profile_suppressions WHERE user_id=$1", [f.a.userId]))
        .rows.length,
      0,
    );
    assert.equal(
      (
        await f.db.query<{ v: number }>(
          "SELECT MAX(version) AS v FROM silverlife_schema_migrations",
        )
      ).rows[0]?.v,
      4,
    );
    await assert.rejects(f.exporter.exportMyData(f.a), /ACCOUNT_NOT_FOUND/);
    await assert.rejects(f.maintenance.purgeMyAccount(f.a), /ACCOUNT_NOT_FOUND/);
    assert.equal((await f.sessions.get(f.b, f.sb.id)).id, f.sb.id);
  }));

test("M5-PG: a failure after cascade deletion rolls back the whole account purge", async () =>
  run(async (f) => {
    await f.complete(f.a, f.sa.id, "a", "retained record");
    await f.profiles.put(f.a, {
      category: "food",
      key: "taste",
      text: "retained preference",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const failing = Object.create(f.db) as PgMemoryDatabase;
    failing.transaction = (body) =>
      f.db.transaction((tx) =>
        body(
          new Proxy(tx, {
            get(target, property) {
              if (property !== "query") return Reflect.get(target, property, target);
              return async (sql: string, params?: unknown[]) => {
                const result = await target.query(sql, params);
                if (sql.startsWith("DELETE FROM users")) throw new Error("INJECTED_AFTER_PURGE");
                return result;
              };
            },
          }),
        ),
      );
    await assert.rejects(
      new PgMemoryMaintenance(failing).purgeMyAccount(f.a),
      /INJECTED_AFTER_PURGE/,
    );
    const data = await f.exporter.exportMyData(f.a);
    assert.equal(data.messages.length, 2);
    assert.equal(data.profiles.length, 1);
  }));

test("M5-PG: export sees one snapshot while a writer commits new conversation and profile", async () =>
  run(async (f) => {
    await f.complete(f.a, f.sa.id, "before", "before input");
    const hooked = Object.create(f.db) as PgMemoryDatabase;
    hooked.transaction = (body) =>
      f.db.transaction((tx) =>
        body(
          new Proxy(tx, {
            get(target, property) {
              if (property !== "query") return Reflect.get(target, property, target);
              return async (sql: string, params?: unknown[]) => {
                const result = await target.query(sql, params);
                if (sql === "SELECT 1 FROM users WHERE id=$1") {
                  await f.complete(f.a, f.sa.id, "after", "after input");
                  await f.profiles.put(f.a, {
                    category: "food",
                    key: "taste",
                    text: "after profile",
                    expectedVersion: 0,
                    source: { kind: "user_direct" },
                  });
                }
                return result;
              };
            },
          }),
        ),
      );
    const before = await new PgMemoryExporter(hooked).exportMyData(f.a);
    assert.equal(before.turns.length, 1);
    assert.equal(before.messages.length, 2);
    assert.equal(before.profiles.length, 0);
    const after = await f.exporter.exportMyData(f.a);
    assert.equal(after.turns.length, 2);
    assert.equal(after.profiles.length, 1);
    assert.equal("contexts" in after, false);
    assert.equal("leaseOwner" in after.turns[0]!, false);
  }));

test("M5-PG: export fails explicitly on quota instead of returning a partial account", async () =>
  run(async (f) => {
    await f.db.query(
      `INSERT INTO sessions(id,user_id,title)
    SELECT $1::text || n::text,$2,'Synthetic quota session' FROM generate_series(1,500) n`,
      [randomUUID(), f.a.userId],
    );
    await assert.rejects(f.exporter.exportMyData(f.a), /MEMORY_EXPORT_TOO_LARGE/);
    assert.equal(
      (
        await f.db.query<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM sessions WHERE user_id=$1",
          [f.a.userId],
        )
      ).rows[0]?.n,
      501,
    );
    assert.equal((await f.exporter.exportMyData(f.b)).sessions.length, 1);
  }));

test("M5-PG: retention honors batch size, active/recent sessions and pending work", async () =>
  run(async (f) => {
    const old1 = await f.sessions.create(f.a, "old 1");
    const old2 = await f.sessions.create(f.a, "old 2");
    const pending = await f.sessions.create(f.a, "pending");
    const recent = await f.sessions.create(f.a, "recent");
    await f.turns.startTurn(f.a, pending.id, { requestId: "pending", input: "pending input" });
    for (const s of [old1, old2, pending, recent])
      await f.sessions.setStatus(f.a, s.id, "archived");
    await f.db.query(
      "UPDATE sessions SET updated_at=now()-interval '100 days' WHERE id=ANY($1::text[])",
      [[old1.id, old2.id, pending.id, f.sa.id]],
    );
    assert.equal(await f.maintenance.pruneArchivedSessions(f.a, { days: 90, limit: 1 }), 1);
    assert.equal(await f.maintenance.pruneArchivedSessions(f.a, { days: 90, limit: 1 }), 1);
    assert.equal(await f.maintenance.pruneArchivedSessions(f.a, { days: 90, limit: 1 }), 0);
    for (const s of [pending, recent, f.sa])
      assert.equal((await f.sessions.get(f.a, s.id)).id, s.id);
  }));

test("M5-PG: lease sweep skips a locked turn and never finalizes its later renewed lease", async () =>
  run(async (f) => {
    await f.turns.startTurn(f.a, f.sa.id, { requestId: "lease", input: "pending input" });
    await f.db.query(
      "UPDATE conversation_turns SET lease_expires_at=now()-interval '1 second' WHERE session_id=$1",
      [f.sa.id],
    );
    const locked = latch();
    const release = latch();
    const holding = f.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM conversation_turns WHERE session_id=$1 FOR UPDATE", [f.sa.id]);
      locked.resolve();
      await release.promise;
      await tx.query(
        "UPDATE conversation_turns SET lease_expires_at=now()+interval '1 minute' WHERE session_id=$1",
        [f.sa.id],
      );
    });
    await locked.promise;
    try {
      assert.equal(await f.maintenance.interruptExpiredTurns(1), 0);
    } finally {
      release.resolve();
      await holding;
    }
    assert.equal(await f.maintenance.interruptExpiredTurns(1), 0);
    assert.equal((await f.turns.getTurn(f.a, f.sa.id, "lease"))?.status, "pending");
  }));

test("M5-PG: expiry cleanup cooperates with the M3 owner lock and preserves revision watermarks", async () =>
  run(async (f) => {
    const key = { category: "food" as const, key: "temporary" };
    const fact = await f.profiles.put(f.a, {
      ...key,
      text: "temporary",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    await f.db.query(
      "UPDATE user_profile_facts SET expires_at=now()-interval '1 day' WHERE id=$1",
      [fact.id],
    );
    const locked = latch();
    const release = latch();
    const holding = f.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [f.a.userId]);
      await tx.query(
        "UPDATE user_profile_facts SET expires_at=now()+interval '1 day' WHERE id=$1",
        [fact.id],
      );
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    try {
      assert.equal(await f.maintenance.purgeExpiredProfiles(1), 0);
    } finally {
      release.resolve();
      await holding;
    }
    assert.equal(await f.maintenance.purgeExpiredProfiles(1), 0);
    await f.db.query(
      "UPDATE user_profile_facts SET expires_at=now()-interval '1 day' WHERE id=$1",
      [fact.id],
    );
    assert.equal(await f.maintenance.purgeExpiredProfiles(1), 1);
    const recreated = await f.profiles.put(f.a, {
      ...key,
      text: "new explicit value",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    assert.equal(recreated.version, 2);
    assert.equal(await f.profiles.isSuppressed(f.a, key), false);
    await assert.rejects(
      f.profiles.put(f.a, {
        ...key,
        text: "stale",
        expectedVersion: fact.version,
        source: { kind: "user_direct" },
      }),
      /PROFILE_VERSION_CONFLICT/,
    );
  }));

test("M5-PG: integrity detects bad context binding, stale snapshots and expired pending metadata", async () =>
  run(async (f) => {
    const context = new PgAgentContextStore(f.db, f.sessions);
    await f.turns.startTurn(f.a, f.sa.id, { requestId: "first", input: "synthetic input" });
    await f.turns.finishTurn(
      f.a,
      f.sa.id,
      { requestId: "first", status: "completed", output: "reply" },
      {
        contextStore: context,
        contextSnapshot: prepareAgentContext(
          [
            { role: "user", content: "synthetic input" },
            { role: "assistant", content: "reply" },
          ],
          {},
          "synthetic input",
          "reply",
        ),
      },
    );
    await f.complete(f.a, f.sa.id, "second", "other input");
    await f.turns.startTurn(f.b, f.sb.id, {
      requestId: "expired",
      input: "sensitive pending phrase",
    });
    await f.db.query(
      "UPDATE conversation_turns SET lease_expires_at=now()-interval '1 second' WHERE session_id=$1",
      [f.sb.id],
    );
    const warn = await f.inspector.inspect();
    assert.equal(warn.healthy, true);
    assert.ok(warn.checks.some((c) => c.code === "STALE_AGENT_CONTEXTS" && c.count >= 1));
    assert.ok(warn.checks.some((c) => c.code === "EXPIRED_PENDING_LEASES" && c.count >= 1));
    await f.db.query(
      "UPDATE agent_context_snapshots SET last_completed_seq=1 WHERE session_id=$1",
      [f.sa.id],
    );
    const bad = await f.inspector.inspect();
    assert.equal(bad.healthy, false);
    assert.ok(bad.checks.some((c) => c.code === "INVALID_CONTEXT_REVISION" && c.count >= 1));
    const text = JSON.stringify(bad);
    for (const secret of [
      f.a.userId,
      f.b.userId,
      f.sa.id,
      "synthetic input",
      "sensitive pending phrase",
    ])
      assert.ok(!text.includes(secret));
  }));

test("M5-PG: concurrent lease workers claim different expired turns in bounded batches", async () =>
  run(async (f) => {
    await f.turns.startTurn(f.a, f.sa.id, { requestId: "expiredA", input: "A pending" });
    await f.turns.startTurn(f.b, f.sb.id, { requestId: "expiredB", input: "B pending" });
    await f.db.query(
      "UPDATE conversation_turns SET lease_expires_at=now()-interval '1 day' WHERE session_id=ANY($1::text[])",
      [[f.sa.id, f.sb.id]],
    );
    const counts = await Promise.all([
      f.maintenance.interruptExpiredTurns(1),
      f.maintenance.interruptExpiredTurns(1),
    ]);
    assert.equal(
      counts.reduce((a, b) => a + b, 0),
      2,
    );
    assert.equal((await f.turns.getTurn(f.a, f.sa.id, "expiredA"))?.status, "interrupted");
    assert.equal((await f.turns.getTurn(f.b, f.sb.id, "expiredB"))?.status, "interrupted");
    assert.equal((await f.turns.listMessages(f.a, f.sa.id)).items.length, 1);
  }));

test("M5-PG: retention cascades message-backed profiles without resetting M3 revision history", async () =>
  run(async (f) => {
    await f.complete(f.a, f.sa.id, "source", "synthetic preference");
    const message = (await f.turns.listMessages(f.a, f.sa.id)).items.find(
      (m) => m.role === "user",
    )!;
    const fact = await f.profiles.put(f.a, {
      category: "food",
      key: "taste",
      text: "synthetic preference",
      expectedVersion: 0,
      source: { kind: "user_message", sessionId: f.sa.id, messageId: message.id },
    });
    await f.sessions.setStatus(f.a, f.sa.id, "archived");
    await f.db.query("UPDATE sessions SET updated_at=now()-interval '100 days' WHERE id=$1", [
      f.sa.id,
    ]);
    assert.equal(await f.maintenance.pruneArchivedSessions(f.a, { days: 90 }), 1);
    assert.equal(await f.profiles.get(f.a, fact), undefined);
    assert.equal((await f.retrieval.search(f.a, "preference")).history.length, 0);
    const next = await f.profiles.put(f.a, {
      category: "food",
      key: "taste",
      text: "new confirmed value",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    assert.equal(next.version, 2);
  }));

test("M5-PG: restore target inspection detects a populated real database without writes", async () =>
  run(async (f) => {
    const actual = await f.db.query<{ name: string }>("SELECT current_database() AS name");
    await assert.rejects(
      assertEmptyRestoreTarget(f.db, actual.rows[0]!.name),
      /RESTORE_TARGET_NOT_EMPTY/,
    );
    assert.equal((await f.sessions.get(f.a, f.sa.id)).id, f.sa.id);
  }));
