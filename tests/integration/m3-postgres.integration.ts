import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../../src/memory/persistence/conversation-store.ts";
import { PgUserProfileStore } from "../../src/memory/profile/store.ts";
import { UserProfileContextService } from "../../src/memory/profile/manager.ts";
import { ProfileConflictError, ProfileValidationError } from "../../src/memory/profile/types.ts";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { migrateM1 } from "../../src/memory/persistence/migrations.ts";
import { migrateM2 } from "../../src/memory/persistence/migrations-m2.ts";
import { PgAgentContextStore } from "../../src/memory/persistence/context-store.ts";
import { PersistentConversationService } from "../../src/memory/manager.ts";
import { AgentRuntime } from "../../src/agent/runtime.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
loadProjectEnv();
const databaseOptions = readTestDatabaseOptions();
const skip = false;
async function fixture() {
  const db = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 4 });
  await db.migrate();
  const sessions = new PgSessionRepository(db);
  const conversations = new PgConversationStore(db, sessions, { leaseSeconds: 30 });
  const profiles = new PgUserProfileStore(db);
  const a = { userId: `m3_${randomUUID()}` };
  const b = { userId: `m3_${randomUUID()}` };
  await sessions.registerUser(a.userId);
  await sessions.registerUser(b.userId);
  const session = await sessions.create(a, "测试人物画像");
  return {
    db,
    sessions,
    conversations,
    profiles,
    a,
    b,
    session,
    async close() {
      await db.query("DELETE FROM users WHERE id=$1 OR id=$2", [a.userId, b.userId]);
      await db.close();
    },
  };
}
async function run(body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture();
  try {
    await body(f);
  } finally {
    await f.close();
  }
}
const payload = (expectedVersion = 0, text = "希望使用简洁的回答") => ({
  category: "communication" as const,
  key: "response_style",
  text,
  expectedVersion,
  source: { kind: "user_direct" as const },
});
test("M3-PG: latest migration remains compatible with M3 and idempotent", { skip }, async () =>
  run(async (f) => {
    await f.db.migrate();
    const q = await f.db.query<{ v: number }>(
      "SELECT MAX(version) AS v FROM silverlife_schema_migrations",
    );
    assert.equal(q.rows[0]?.v, 4);
  }),
);
test("M3-PG: versioned CAS create, update, forget and suppress", { skip }, async () =>
  run(async (f) => {
    const a = await f.profiles.put(f.a, payload());
    assert.equal(a.version, 1);
    await assert.rejects(f.profiles.put(f.a, payload()), ProfileConflictError);
    const b = await f.profiles.put(f.a, payload(1, "回答尽量详细"));
    assert.equal(b.version, 2);
    await assert.rejects(
      f.profiles.forget(f.a, { category: "communication", key: "response_style" }, 1),
      ProfileConflictError,
    );
    assert.equal(
      await f.profiles.forget(f.a, { category: "communication", key: "response_style" }, 2),
      true,
    );
    assert.equal(
      await f.profiles.get(f.a, { category: "communication", key: "response_style" }),
      undefined,
    );
    assert.equal(
      await f.profiles.isSuppressed(f.a, { category: "communication", key: "response_style" }),
      true,
    );
    const audit = await f.profiles.listAudit(f.a);
    assert.deepEqual(
      audit.map((x) => x.action),
      ["forgotten", "updated", "created"],
    );
    assert.ok(!JSON.stringify(audit).includes("回答尽量详细"));
    const reenabled = await f.profiles.put(f.a, payload());
    assert.equal(reenabled.version, 3);
    assert.equal(
      await f.profiles.isSuppressed(f.a, { category: "communication", key: "response_style" }),
      false,
    );
  }),
);
test("M3-PG: multiple concurrent creates have one winner", { skip }, async () =>
  run(async (f) => {
    const results = await Promise.allSettled([
      f.profiles.put(f.a, payload()),
      f.profiles.put(f.a, payload()),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
  }),
);
test("M3-PG: users cannot read or mutate each other's profile", { skip }, async () =>
  run(async (f) => {
    await f.profiles.put(f.a, payload());
    assert.equal(
      await f.profiles.get(f.b, { category: "communication", key: "response_style" }),
      undefined,
    );
    assert.equal((await f.profiles.list(f.b)).items.length, 0);
    await assert.rejects(f.profiles.put(f.b, payload(1, "恶意覆盖")), ProfileConflictError);
    assert.equal(
      (await f.profiles.get(f.a, { category: "communication", key: "response_style" }))?.text,
      "希望使用简洁的回答",
    );
  }),
);
test("M3-PG: message-source proof must be same owner's real user message", { skip }, async () =>
  run(async (f) => {
    await f.conversations.startTurn(f.a, f.session.id, {
      requestId: "pref",
      input: "以后请用简洁的回答",
    });
    await f.conversations.finishTurn(f.a, f.session.id, {
      requestId: "pref",
      status: "completed",
      output: "好的",
    });
    const msg = (await f.conversations.listMessages(f.a, f.session.id)).items.find(
      (x) => x.role === "user",
    )!;
    const created = await f.profiles.put(f.a, {
      ...payload(),
      source: { kind: "user_message", sessionId: f.session.id, messageId: msg.id },
    });
    assert.equal(created.source.kind, "user_message");
    await assert.rejects(
      f.profiles.put(f.b, {
        ...payload(),
        source: { kind: "user_message", sessionId: f.session.id, messageId: msg.id },
      }),
      ProfileValidationError,
    );
    await assert.rejects(
      f.profiles.put(f.a, {
        ...payload(1),
        source: { kind: "user_message", sessionId: f.session.id, messageId: "unknown" },
      }),
      ProfileValidationError,
    );
    const assistant = (await f.conversations.listMessages(f.a, f.session.id)).items.find(
      (x) => x.role === "assistant",
    )!;
    await assert.rejects(
      f.profiles.put(f.a, {
        ...payload(1),
        source: { kind: "user_message", sessionId: f.session.id, messageId: assistant.id },
      }),
      ProfileValidationError,
    );
    await f.profiles.put(f.a, { ...payload(), key: "direct_setting" });
    // Delete source session -> delete derived facts, leaving user-direct facts untouched.
    await f.sessions.delete(f.a, f.session.id);
    assert.equal(
      await f.profiles.get(f.a, { category: "communication", key: "response_style" }),
      undefined,
    );
    assert.ok(await f.profiles.get(f.a, { category: "communication", key: "direct_setting" }));
    const recreated = await f.profiles.put(f.a, payload());
    assert.equal(recreated.version, 2);
    await assert.rejects(f.profiles.put(f.a, payload(created.version)), ProfileConflictError);
  }),
);

test("M3-PG: forgotten and recreated keys reject earlier-generation CAS updates", async () =>
  run(async (f) => {
    const old = await f.profiles.put(f.a, payload());
    await f.profiles.forget(f.a, old, old.version);
    const current = await f.profiles.put(f.a, payload(0, "new confirmed preference"));
    assert.equal(current.version, 2);
    await assert.rejects(
      f.profiles.put(f.a, payload(old.version, "stale overwrite")),
      ProfileConflictError,
    );
    await assert.rejects(f.profiles.forget(f.a, current, old.version), ProfileConflictError);
    assert.equal((await f.profiles.get(f.a, current))?.text, "new confirmed preference");
  }));
test("M3-PG: concurrent CAS updates and forget have only one winner", async () =>
  run(async (f) => {
    const fact = await f.profiles.put(f.a, payload());
    const results = await Promise.allSettled([
      f.profiles.put(f.a, payload(fact.version, "new confirmed preference")),
      f.profiles.forget(f.a, fact, fact.version),
    ]);
    assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(results.filter((x) => x.status === "rejected").length, 1);
    const saved = await f.profiles.get(f.a, fact);
    assert.equal(await f.profiles.isSuppressed(f.a, fact), saved === undefined);
  }));
test("M3-PG: forgetting an unknown key records suppression without creating a value", async () =>
  run(async (f) => {
    const key = { category: "communication" as const, key: "unknown_setting" };
    assert.equal(await f.profiles.forget(f.a, key, 0), false);
    assert.equal(await f.profiles.isSuppressed(f.a, key), true);
    assert.equal(await f.profiles.isSuppressed(f.b, key), false);
    assert.equal((await f.profiles.list(f.a)).items.length, 0);
    assert.deepEqual(await f.profiles.listAudit(f.a), []);
  }));

function auditFailureDatabase(db: PgMemoryDatabase): PgMemoryDatabase {
  const failing = Object.create(db) as PgMemoryDatabase;
  failing.transaction = (body) =>
    db.transaction(async (tx) => {
      const proxy = new Proxy(tx, {
        get(target, key) {
          if (key === "query")
            return (...args: unknown[]) => {
              if (typeof args[0] === "string" && args[0].includes("INSERT INTO user_profile_audit"))
                throw new Error("INJECTED_AUDIT_FAILURE");
              return Reflect.apply(target.query, target, args);
            };
          return Reflect.get(target, key);
        },
      });
      return body(proxy);
    });
  return failing;
}
test("M3-PG: audit failure rolls back fact creation and suppression removal", async () =>
  run(async (f) => {
    const key = { category: "communication" as const, key: "response_style" };
    await f.profiles.forget(f.a, key, 0);
    const failing = new PgUserProfileStore(auditFailureDatabase(f.db));
    await assert.rejects(failing.put(f.a, payload()), /INJECTED_AUDIT_FAILURE/);
    assert.equal(await f.profiles.get(f.a, key), undefined);
    assert.equal(await f.profiles.isSuppressed(f.a, key), true);
    assert.deepEqual(await f.profiles.listAudit(f.a), []);
  }));
test("M3-PG: audit failure rolls back physical deletion and suppression creation", async () =>
  run(async (f) => {
    const fact = await f.profiles.put(f.a, payload());
    const failing = new PgUserProfileStore(auditFailureDatabase(f.db));
    await assert.rejects(failing.forget(f.a, fact, fact.version), /INJECTED_AUDIT_FAILURE/);
    assert.equal((await f.profiles.get(f.a, fact))?.version, fact.version);
    assert.equal(await f.profiles.isSuppressed(f.a, fact), false);
    assert.deepEqual(
      (await f.profiles.listAudit(f.a)).map((x) => x.action),
      ["created"],
    );
  }));
test("M3-PG: expiry is visible for management but absent from Agent projection", async () =>
  run(async (f) => {
    const fact = await f.profiles.put(f.a, payload());
    await f.db.query(
      "UPDATE user_profile_facts SET expires_at=now()-interval '1 second' WHERE id=$1",
      [fact.id],
    );
    assert.ok(await f.profiles.get(f.a, fact));
    const view = await new UserProfileContextService(f.profiles).loadForAgent(f.a);
    assert.equal(view.selected, 0);
    assert.ok(!view.content.includes(fact.text));
  }));
test("M3-PG: database constraints bind message provenance to the same owner", async () =>
  run(async (f) => {
    const fact = await f.profiles.put(f.a, payload());
    await assert.rejects(
      f.db.query("UPDATE user_profile_facts SET value_json='{}'::jsonb WHERE id=$1", [fact.id]),
      { code: "23514" },
    );
    const second = await f.sessions.create(f.b);
    await f.conversations.startTurn(f.b, second.id, {
      requestId: "b",
      input: "another user's text",
    });
    const msg = (await f.conversations.listMessages(f.b, second.id)).items[0];
    await assert.rejects(
      f.db.query(
        `UPDATE user_profile_facts SET source_kind='user_message',source_session_id=$1,source_message_id=$2
    WHERE id=$3`,
        [second.id, msg.id, fact.id],
      ),
      { code: "23503" },
    );
  }));
test("M3-PG: profile mutations leave M1 dialog and M2 snapshot unchanged", async () =>
  run(async (f) => {
    const context = new PgAgentContextStore(f.db, f.sessions);
    const runtime = new AgentRuntime(
      {
        async generate() {
          return { type: "final", content: "synthetic answer" };
        },
      },
      new ToolRegistry(),
    );
    const service = new PersistentConversationService(f.sessions, f.conversations, runtime, {
      contextStore: context,
    });
    await service.answer(f.a, f.session.id, "ctx", "synthetic input");
    const before = await context.loadCurrent(f.a, f.session.id);
    const messages = await f.conversations.listMessages(f.a, f.session.id);
    const fact = await f.profiles.put(f.a, payload());
    await f.profiles.forget(f.a, fact, fact.version);
    assert.deepEqual(await context.loadCurrent(f.a, f.session.id), before);
    assert.deepEqual(await f.conversations.listMessages(f.a, f.session.id), messages);
  }));
test("M3-PG: explicit v2 upgrade preserves M1/M2 data and adds user profile storage", async () => {
  const admin = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 1 });
  const schema = `m3_upgrade_${randomUUID().replaceAll("-", "")}`;
  if (!/^m3_upgrade_[a-f0-9]{32}$/.test(schema)) throw new Error("INVALID_TEST_SCHEMA");
  let created = false;
  let db: PgMemoryDatabase | undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    const isolated = { ...databaseOptions, options: `-c search_path=${schema}`, maxConnections: 2 };
    if (isolated.connectionString) {
      const endpoint = new URL(isolated.connectionString);
      endpoint.searchParams.set("options", isolated.options);
      isolated.connectionString = endpoint.toString();
    }
    db = new PgMemoryDatabase(isolated);
    await migrateM1(db);
    await migrateM2(db);
    const sessions = new PgSessionRepository(db);
    const p = { userId: `upgrade_${randomUUID()}` };
    await sessions.registerUser(p.userId);
    const session = await sessions.create(p);
    const conversations = new PgConversationStore(db, sessions);
    const context = new PgAgentContextStore(db, sessions);
    const service = new PersistentConversationService(
      sessions,
      conversations,
      new AgentRuntime(
        {
          async generate() {
            return { type: "final", content: "retained answer" };
          },
        },
        new ToolRegistry(),
      ),
      { contextStore: context },
    );
    await service.answer(p, session.id, "before", "retained input");
    const old = await context.loadCurrent(p, session.id);
    await db.migrate();
    await db.migrate();
    assert.deepEqual(await context.loadCurrent(p, session.id), old);
    assert.deepEqual(
      (await conversations.getCompletedHistory(p, session.id)).map((x) => x.content),
      ["retained input", "retained answer"],
    );
    assert.equal((await new PgUserProfileStore(db).put(p, payload())).version, 1);
  } finally {
    try {
      await db?.close();
      if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.close();
    }
  }
});
test("M3-PG: separate sessions share user profile without content leakage", { skip }, async () =>
  run(async (f) => {
    const s2 = await f.sessions.create(f.a, "第二会话");
    const profile = await f.profiles.put(f.a, payload());
    const service = new UserProfileContextService(f.profiles);
    const projection = await service.loadForAgent(f.a);
    assert.match(projection.content, /希望使用简洁的回答/);
    assert.equal((await f.conversations.listMessages(f.a, s2.id)).items.length, 0);
    assert.equal(
      (await f.profiles.get(f.a, { category: profile.category, key: profile.key }))?.text,
      profile.text,
    );
    assert.equal((await service.loadForAgent(f.b)).selected, 0);
  }),
);
test("M3-PG: list pagination and expiry filtering", { skip }, async () =>
  run(async (f) => {
    for (let i = 0; i < 5; i++)
      await f.profiles.put(f.a, { ...payload(), key: `pref_${i}`, text: `item${i}` });
    await f.profiles.put(f.a, {
      ...payload(),
      key: "temporary",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    // Expired row is created via SQL to test database-side read expiry, not API past-expiry writes.
    await f.db.query(
      "UPDATE user_profile_facts SET expires_at=now()-interval '1 minute' WHERE user_id=$1 AND fact_key='temporary'",
      [f.a.userId],
    );
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await f.profiles.list(f.a, { limit: 2, ...(cursor ? { cursor } : {}) });
      all.push(...page.items.map((i) => i.key));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(all.length, 5);
    assert.equal((await f.profiles.list(f.a, { includeExpired: true })).items.length, 6);
  }),
);
