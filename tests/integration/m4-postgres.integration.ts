import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../../src/memory/persistence/conversation-store.ts";
import { PgUserProfileStore } from "../../src/memory/profile/store.ts";
import { PgCrossSessionMemoryRetriever } from "../../src/memory/retrieval/retriever.ts";
import { renderMemoryProjection, literalIlikePattern } from "../../src/memory/retrieval/types.ts";
import { CrossSessionMemoryService } from "../../src/memory/retrieval/manager.ts";
import { UserProfileContextService } from "../../src/memory/profile/manager.ts";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { PgAgentContextStore } from "../../src/memory/persistence/context-store.ts";
import { prepareAgentContext } from "../../src/memory/context/types.ts";
import { migrateM1 } from "../../src/memory/persistence/migrations.ts";
import { migrateM2 } from "../../src/memory/persistence/migrations-m2.ts";
import { migrateM3 } from "../../src/memory/persistence/migrations-m3.ts";

loadProjectEnv();
const databaseOptions = readTestDatabaseOptions();
const skip = false;

async function withFixture(
  body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
): Promise<void> {
  const f = await fixture();
  try {
    await body(f);
  } finally {
    await f.close();
  }
}
async function fixture() {
  const db = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 4 });
  let migrated = false;
  const a = { userId: `m4_${randomUUID()}` };
  const b = { userId: `m4_${randomUUID()}` };
  try {
    await db.migrate();
    migrated = true;
    const sessions = new PgSessionRepository(db);
    const conversations = new PgConversationStore(db, sessions, { leaseSeconds: 30 });
    const profiles = new PgUserProfileStore(db);
    const retriever = new PgCrossSessionMemoryRetriever(db, profiles);
    await sessions.registerUser(a.userId);
    await sessions.registerUser(b.userId);
    const previous = await sessions.create(a, "旧会话");
    const current = await sessions.create(a, "当前会话");
    const other = await sessions.create(b, "另一位用户");
    async function completed(
      principal: typeof a,
      sessionId: string,
      requestId: string,
      input: string,
    ) {
      await conversations.startTurn(principal, sessionId, { requestId, input });
      await conversations.finishTurn(principal, sessionId, {
        requestId,
        status: "completed",
        output: "已收到",
      });
    }
    return {
      db,
      sessions,
      conversations,
      profiles,
      retriever,
      a,
      b,
      previous,
      current,
      other,
      completed,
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

test("M4-PG: migrate to v4 idempotently and pg_trgm index exists", { skip }, async () =>
  withFixture(async (f) => {
    await f.db.migrate();
    const version = await f.db.query<{ v: number }>(
      "SELECT MAX(version) AS v FROM silverlife_schema_migrations",
    );
    assert.equal(version.rows[0]?.v, 4);
    const indexes = await f.db.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE indexname='ix_m4_conversation_content_trgm'",
    );
    assert.equal(indexes.rows.length, 1);
  }),
);
test(
  "M4-PG: same-owner cross-session keyword retrieval and no assistant messages",
  { skip },
  async () =>
    withFixture(async (f) => {
      await f.completed(f.a, f.previous.id, "p1", "我喜欢清淡菜");
      await f.completed(f.a, f.current.id, "p2", "我今天想吃清淡菜");
      await f.completed(f.b, f.other.id, "b1", "清淡菜是别人的秘密");
      const result = await f.retriever.search(f.a, "清淡", { excludeSessionId: f.current.id });
      assert.equal(result.history.length, 1);
      assert.equal(result.history[0]?.sessionId, f.previous.id);
      assert.equal(result.history[0]?.content, "我喜欢清淡菜");
      assert.ok(result.history.every((h) => !h.content.includes("已收到")));
      assert.ok(!JSON.stringify(result).includes("别人的秘密"));
      const other = await f.retriever.search(f.b, "清淡");
      assert.equal(other.history.length, 1);
      assert.equal(other.history[0]?.sessionId, f.other.id);
    }),
);
test("M4-PG: unfinished turns are never retrieved", { skip }, async () =>
  withFixture(async (f) => {
    await f.conversations.startTurn(f.a, f.previous.id, {
      requestId: "pending1",
      input: "喜欢清淡饭",
    });
    assert.equal((await f.retriever.search(f.a, "清淡")).history.length, 0);
    await f.conversations.finishTurn(f.a, f.previous.id, {
      requestId: "pending1",
      status: "failed",
      errorCode: "MODEL_FAILED",
    });
    assert.equal((await f.retriever.search(f.a, "清淡")).history.length, 0);
  }),
);
test(
  "M4-PG: profile retrieval, scoped provenance, and deliberate historical read",
  { skip },
  async () =>
    withFixture(async (f) => {
      await f.completed(f.a, f.previous.id, "p1", "吃饭希望清淡");
      const fact = await f.profiles.put(f.a, {
        category: "food",
        key: "taste",
        text: "喜欢清淡的菜",
        expectedVersion: 0,
        source: { kind: "user_direct" },
      });
      const result = await f.retriever.search(f.a, "清淡", { excludeSessionId: f.current.id });
      assert.equal(result.profiles.length, 1);
      assert.equal(result.profiles[0]?.fact.id, fact.id);
      assert.ok(result.history.length > 0);
      const profileOnly = renderMemoryProjection(result);
      assert.equal(profileOnly.selectedHistory, 0);
      assert.equal(renderMemoryProjection(result, { includeHistory: true }).selectedHistory, 1);
      assert.equal((await f.retriever.search(f.b, "清淡")).profiles.length, 0);
      await f.profiles.forget(f.a, { category: "food", key: "taste" }, fact.version);
      const after = await f.retriever.search(f.a, "清淡");
      assert.equal(after.profiles.length, 0);
      assert.equal(renderMemoryProjection(after).selectedHistory, 0);
      // Raw conversation remains for explicit user-requested retrieval, not auto profile injection.
      assert.equal(after.history.length, 1);
    }),
);
test("M4-PG: recent user history browse and deletion of source session", { skip }, async () =>
  withFixture(async (f) => {
    await f.completed(f.a, f.previous.id, "old", "我提过去公园散步");
    await f.completed(f.a, f.current.id, "new", "我提过晨跑");
    const list = await f.retriever.listRecentUserHistory(f.a, { excludeSessionId: f.current.id });
    assert.deepEqual(
      list.map((x) => x.content),
      ["我提过去公园散步"],
    );
    await f.sessions.delete(f.a, f.previous.id);
    assert.equal((await f.retriever.search(f.a, "公园")).history.length, 0);
    assert.equal(
      (await f.retriever.listRecentUserHistory(f.a, { excludeSessionId: f.current.id })).length,
      0,
    );
  }),
);

test("M4-PG: default profiles respect forget and expiry without restoring historical preferences", async () =>
  withFixture(async (f) => {
    await f.completed(f.a, f.previous.id, "old", "过去说过喜欢清淡");
    const fact = await f.profiles.put(f.a, {
      category: "food",
      key: "taste",
      text: "喜欢清淡",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const memory = new CrossSessionMemoryService(
      new UserProfileContextService(f.profiles),
      f.retriever,
    );
    assert.equal((await memory.loadDefaultProfile(f.a)).selected, 1);
    await f.profiles.forget(f.a, fact, fact.version);
    assert.equal((await memory.loadDefaultProfile(f.a)).selected, 0);
    const historical = await memory.recallHistory(f.a, "清淡");
    assert.equal(historical.result.profiles.length, 0);
    assert.equal(historical.projection.selectedHistory, 1);
    assert.equal(await f.profiles.get(f.a, fact), undefined);
    await f.profiles.put(f.a, {
      category: "food",
      key: "expired",
      text: "清淡临时偏好",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    await f.db.query(
      "UPDATE user_profile_facts SET expires_at=now()-interval '1 minute' WHERE user_id=$1",
      [f.a.userId],
    );
    assert.equal((await f.retriever.search(f.a, "清淡")).profiles.length, 0);
    assert.equal((await memory.loadDefaultProfile(f.a)).selected, 0);
  }));

test("M4-PG: full-width matching and SQL wildcard escaping agree with literal semantics", async () =>
  withFixture(async (f) => {
    await f.completed(f.a, f.previous.id, "width", "我使用 ＰｏｓｔｇｒｅＳＱＬ 数据库");
    await f.completed(f.a, f.previous.id, "literal", "literal 20%_\\ marker");
    await f.completed(f.a, f.previous.id, "decoy", "literal 20xyz marker");
    assert.equal((await f.retriever.search(f.a, "PostgreSQL")).history.length, 1);
    assert.equal((await f.retriever.search(f.a, "ＰｏｓｔｇｒｅＳＱＬ")).history.length, 1);
    const escaped = await f.db.query<{ content: string }>(
      `SELECT m.content FROM conversation_messages m JOIN sessions s ON s.id=m.session_id
     WHERE s.user_id=$1 AND m.role='user' AND m.content ILIKE $2`,
      [f.a.userId, literalIlikePattern("20%_\\")],
    );
    assert.deepEqual(
      escaped.rows.map((r) => r.content),
      ["literal 20%_\\ marker"],
    );
    await f.completed(f.b, f.other.id, "private", "unrelated private marker");
    assert.equal((await f.retriever.search(f.a, "%' OR 1=1 --")).history.length, 0);
    assert.equal(
      (await f.retriever.search({ userId: `missing_${randomUUID()}` }, "marker")).history.length,
      0,
    );
  }));

test("M4-PG: cancelled and interrupted turns stay excluded, including recent browse", async () =>
  withFixture(async (f) => {
    for (const status of ["cancelled", "interrupted"] as const) {
      await f.conversations.startTurn(f.a, f.previous.id, {
        requestId: status,
        input: `清淡 ${status}`,
      });
      if (status === "cancelled") {
        await f.conversations.finishTurn(f.a, f.previous.id, { requestId: status, status });
      } else {
        await f.db.query(
          "UPDATE conversation_turns SET status='interrupted',lease_owner=NULL,lease_expires_at=NULL WHERE session_id=$1 AND request_id=$2",
          [f.previous.id, status],
        );
      }
    }
    assert.equal((await f.retriever.search(f.a, "清淡")).history.length, 0);
    assert.equal((await f.retriever.listRecentUserHistory(f.a)).length, 0);
  }));

test("M4-PG: keyword overlap precedes recency, returned hits and projection report omitted results", async () =>
  withFixture(async (f) => {
    await f.completed(f.a, f.previous.id, "both", "alpha beta");
    await f.completed(f.a, f.previous.id, "one", "alpha");
    await f.db.query(
      "UPDATE conversation_messages SET created_at=now()-interval '5 days' WHERE session_id=$1 AND content='alpha beta'",
      [f.previous.id],
    );
    const result = await f.retriever.search(f.a, "alpha beta", { maxHistory: 1, maxProfiles: 0 });
    assert.equal(result.history[0]?.content, "alpha beta");
    assert.deepEqual(result.history[0]?.matchedTerms, ["alpha", "beta"]);
    assert.equal(result.historyTruncated, true);
    assert.equal(renderMemoryProjection(result, { includeHistory: true }).truncated, true);
    assert.equal((await f.retriever.listRecentUserHistory(f.a, { limit: 1 }))[0]?.content, "alpha");
  }));

test("M4-PG: explicit v3 upgrade preserves M1 history, M2 snapshot and M3 version state", async () => {
  const admin = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 1 });
  const schema = `m4_upgrade_${randomUUID().replaceAll("-", "")}`;
  if (!/^m4_upgrade_[a-f0-9]{32}$/.test(schema)) throw new Error("INVALID_TEST_SCHEMA");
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
    await migrateM3(db);
    const sessions = new PgSessionRepository(db);
    const p = { userId: `upgrade_${randomUUID()}` };
    await sessions.registerUser(p.userId);
    const session = await sessions.create(p);
    const conversations = new PgConversationStore(db, sessions);
    const context = new PgAgentContextStore(db, sessions);
    const profiles = new PgUserProfileStore(db);
    await conversations.startTurn(p, session.id, {
      requestId: "before",
      input: "retained keyword",
    });
    await conversations.finishTurn(
      p,
      session.id,
      { requestId: "before", status: "completed", output: "retained answer" },
      {
        contextStore: context,
        contextSnapshot: prepareAgentContext(
          [
            { role: "user", content: "retained keyword" },
            { role: "assistant", content: "retained answer" },
          ],
          { summary: null, compactedTurnCount: 0 },
          "retained keyword",
          "retained answer",
        ),
      },
    );
    const fact = await profiles.put(p, {
      category: "food",
      key: "taste",
      text: "retained keyword",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    await profiles.forget(p, fact, fact.version);
    const oldContext = await context.loadCurrent(p, session.id);
    const oldHistory = await conversations.getCompletedHistory(p, session.id);
    const oldAudit = await profiles.listAudit(p);
    await db.migrate();
    await db.migrate();
    assert.deepEqual(await context.loadCurrent(p, session.id), oldContext);
    assert.deepEqual(await conversations.getCompletedHistory(p, session.id), oldHistory);
    assert.deepEqual(await profiles.listAudit(p), oldAudit);
    assert.equal(await profiles.isSuppressed(p, fact), true);
    const search = new PgCrossSessionMemoryRetriever(db, profiles);
    assert.equal((await search.search(p, "keyword")).history[0]?.content, "retained keyword");
    assert.deepEqual(await context.loadCurrent(p, session.id), oldContext);
    const recreated = await profiles.put(p, {
      category: "food",
      key: "taste",
      text: "fresh keyword",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    assert.equal(recreated.version, 2);
  } finally {
    try {
      await db?.close();
      if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.close();
    }
  }
});
