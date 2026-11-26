import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../../src/memory/persistence/conversation-store.ts";
import { MemoryAccessError, MemoryConflictError } from "../../src/memory/persistence/types.ts";
import { PersistentConversationService } from "../../src/memory/manager.ts";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";

// Never run destructive tests against a production database.
loadProjectEnv();
const databaseOptions = readTestDatabaseOptions();
const disabled = false;

type Setup = Awaited<ReturnType<typeof fixture>>;
async function fixture() {
  const db = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 4 });
  await db.migrate();
  const sessions = new PgSessionRepository(db);
  const conversation = new PgConversationStore(db, sessions, { leaseSeconds: 30 });
  const A = { userId: `test_${randomUUID()}` };
  const B = { userId: `test_${randomUUID()}` };
  await sessions.registerUser(A.userId);
  await sessions.registerUser(B.userId);
  return {
    db,
    sessions,
    conversation,
    A,
    B,
    async cleanup() {
      await db.query("DELETE FROM users WHERE id=$1 OR id=$2", [A.userId, B.userId]);
      await db.close();
    },
  };
}
async function withFixture(body: (f: Setup) => Promise<void>) {
  const f = await fixture();
  try {
    await body(f);
  } finally {
    await f.cleanup();
  }
}

test("M1-PG schema migration is idempotent", { skip: disabled }, async () =>
  withFixture(async (f) => {
    await f.db.migrate();
    const v = await f.db.query<{ version: number }>(
      "SELECT version FROM silverlife_schema_migrations ORDER BY version",
    );
    assert.deepEqual(
      v.rows.map((row) => row.version),
      [1, 2, 3, 4],
    );
  }),
);

test("M1-PG session CRUD, archive, status, pagination", { skip: disabled }, async () =>
  withFixture(async (f) => {
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push((await f.sessions.create(f.A, `会话${i}`)).id);
    const all: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await f.sessions.list(f.A, { limit: 2, ...(cursor ? { cursor } : {}) });
      all.push(...page.items.map((v) => v.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    assert.equal(new Set(all).size, 6);
    assert.deepEqual(new Set(all), new Set(ids));
    const rename = await f.sessions.rename(f.A, ids[0]!, "更新名称");
    assert.equal(rename.title, "更新名称");
    await f.sessions.setStatus(f.A, ids[0]!, "archived");
    assert.equal((await f.sessions.list(f.A, { status: "archived" })).items.length, 1);
    await assert.rejects(
      f.conversation.startTurn(f.A, ids[0]!, { requestId: "r1", input: "你好" }),
      MemoryConflictError,
    );
    await f.sessions.setStatus(f.A, ids[0]!, "active");
    await f.sessions.delete(f.A, ids[0]!);
    await assert.rejects(f.sessions.get(f.A, ids[0]!), MemoryAccessError);
  }),
);

test("M1-PG cross-user reads and writes never leak", { skip: disabled }, async () =>
  withFixture(async (f) => {
    const s = await f.sessions.create(f.A, "私有");
    await assert.rejects(f.sessions.get(f.B, s.id), MemoryAccessError);
    await assert.rejects(f.sessions.rename(f.B, s.id, "恶意"), MemoryAccessError);
    await assert.rejects(
      f.conversation.startTurn(f.B, s.id, { requestId: "r", input: "越权" }),
      MemoryAccessError,
    );
    await assert.rejects(f.conversation.listMessages(f.B, s.id), MemoryAccessError);
    await assert.rejects(f.sessions.delete(f.B, s.id), MemoryAccessError);
    assert.equal((await f.sessions.list(f.B)).items.length, 0);
  }),
);

test(
  "M1-PG same request is idempotent, different payload is rejected",
  { skip: disabled },
  async () =>
    withFixture(async (f) => {
      const s = await f.sessions.create(f.A);
      const [a, b] = await Promise.all([
        f.conversation.startTurn(f.A, s.id, { requestId: "same", input: "你好" }),
        f.conversation.startTurn(f.A, s.id, { requestId: "same", input: "你好" }),
      ]);
      assert.equal([a, b].filter((x) => x.created).length, 1);
      await assert.rejects(
        f.conversation.startTurn(f.A, s.id, { requestId: "same", input: "别的内容" }),
        MemoryConflictError,
      );
      await assert.rejects(
        f.conversation.startTurn(f.A, s.id, { requestId: "new", input: "并发" }),
        MemoryConflictError,
      );
      const done = { requestId: "same", status: "completed" as const, output: "你好！" };
      await f.conversation.finishTurn(f.A, s.id, done);
      await f.conversation.finishTurn(f.A, s.id, done);
      await assert.rejects(
        f.conversation.finishTurn(f.A, s.id, { ...done, output: "不同答案" }),
        MemoryConflictError,
      );
      const msgs = (await f.conversation.listMessages(f.A, s.id)).items;
      assert.deepEqual(
        msgs.map((m) => m.role),
        ["user", "assistant"],
      );
    }),
);

test(
  "M1-PG cross-instance contention remains one pending turn per session",
  { skip: disabled },
  async () =>
    withFixture(async (f) => {
      const second = new PgConversationStore(f.db, f.sessions, {
        instanceId: "second_worker",
        leaseSeconds: 30,
      });
      const s = await f.sessions.create(f.A);
      const settled = await Promise.allSettled([
        f.conversation.startTurn(f.A, s.id, { requestId: "a", input: "one" }),
        second.startTurn(f.A, s.id, { requestId: "b", input: "two" }),
      ]);
      assert.equal(settled.filter((x) => x.status === "fulfilled").length, 1);
      assert.equal(settled.filter((x) => x.status === "rejected").length, 1);
      const count = await f.db.query<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM conversation_turns WHERE session_id=$1 AND status='pending'",
        [s.id],
      );
      assert.equal(Number(count.rows[0]?.n), 1);
    }),
);

test("M1-PG message sequence and cursor pagination are stable", { skip: disabled }, async () =>
  withFixture(async (f) => {
    const s = await f.sessions.create(f.A);
    for (let i = 0; i < 6; i++) {
      await f.conversation.startTurn(f.A, s.id, { requestId: `r${i}`, input: `问${i}` });
      await f.conversation.finishTurn(f.A, s.id, {
        requestId: `r${i}`,
        status: "completed",
        output: `答${i}`,
      });
    }
    const all: number[] = [];
    let beforeSeq: number | undefined;
    do {
      const page = await f.conversation.listMessages(f.A, s.id, {
        limit: 3,
        ...(beforeSeq ? { beforeSeq } : {}),
      });
      all.push(...page.items.map((v) => v.seq));
      beforeSeq = page.nextCursor ? Number(page.nextCursor) : undefined;
    } while (beforeSeq);
    assert.deepEqual(
      [...all].sort((a, b) => a - b),
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
    assert.equal(new Set(all).size, 12);
  }),
);

test(
  "M1-PG restart with new instance, expired pending is interrupted not replayed",
  { skip: disabled },
  async () =>
    withFixture(async (f) => {
      const s = await f.sessions.create(f.A);
      await f.conversation.startTurn(f.A, s.id, { requestId: "unknown", input: "调用外部写操作" });
      const live = new PgConversationStore(f.db, f.sessions, {
        instanceId: "new_worker",
        leaseSeconds: 30,
      });
      assert.equal(await live.reconcileExpired(), 0); // Old worker may still be running
      await f.db.query(
        "UPDATE conversation_turns SET lease_expires_at=now()-interval '1 second' WHERE session_id=$1",
        [s.id],
      );
      assert.equal(await live.reconcileExpired(), 1);
      assert.equal((await live.getTurn(f.A, s.id, "unknown"))?.status, "interrupted");
      assert.equal(
        (await live.startTurn(f.A, s.id, { requestId: "unknown", input: "调用外部写操作" }))
          .created,
        false,
      );
      await assert.rejects(
        f.conversation.finishTurn(f.A, s.id, {
          requestId: "unknown",
          status: "completed",
          output: "done",
        }),
        MemoryConflictError,
      );
    }),
);

test(
  "M1-PG Agent integration recovers visible history, no duplicate current input",
  { skip: disabled },
  async () =>
    withFixture(async (f) => {
      const s = await f.sessions.create(f.A);
      let calls = 0;
      const service = new PersistentConversationService(f.sessions, f.conversation, {
        async run(_input, previousMessages) {
          calls++;
          if (calls === 1) assert.equal(previousMessages.length, 0);
          if (calls === 2)
            assert.deepEqual(
              previousMessages.map((x) => x.content),
              ["你好", "回复1"],
            );
          return { status: "completed", text: `回复${calls}` };
        },
      });
      assert.equal((await service.answer(f.A, s.id, "r1", "你好")).executed, true);
      assert.equal((await service.answer(f.A, s.id, "r1", "你好")).executed, false);
      await service.answer(f.A, s.id, "r2", "再见");
      assert.equal(calls, 2);
    }),
);

test("M1-PG failed agent run is finalized, no silent retry", { skip: disabled }, async () =>
  withFixture(async (f) => {
    const s = await f.sessions.create(f.A);
    let calls = 0;
    const service = new PersistentConversationService(f.sessions, f.conversation, {
      async run() {
        calls++;
        throw new Error("MODEL_UNAVAILABLE");
      },
    });
    await assert.rejects(service.answer(f.A, s.id, "fail", "失败场景"), /MODEL_UNAVAILABLE/);
    const retry = await service.answer(f.A, s.id, "fail", "失败场景");
    assert.equal(retry.executed, false);
    assert.equal(retry.turn.status, "failed");
    assert.equal(calls, 1);
  }),
);

test(
  "M1-PG pending session cannot be deleted; cascading delete clears finalized rows",
  { skip: disabled },
  async () =>
    withFixture(async (f) => {
      const s = await f.sessions.create(f.A);
      await f.conversation.startTurn(f.A, s.id, { requestId: "r", input: "未完成" });
      await assert.rejects(f.sessions.delete(f.A, s.id), MemoryConflictError);
      await f.conversation.finishTurn(f.A, s.id, {
        requestId: "r",
        status: "cancelled",
        errorCode: "USER_ABORTED",
      });
      await f.sessions.delete(f.A, s.id);
      const rows = await f.db.query<{ n: string }>(
        "SELECT COUNT(*)::text AS n FROM conversation_messages WHERE session_id=$1",
        [s.id],
      );
      assert.equal(Number(rows.rows[0]!.n), 0);
    }),
);

test(
  "M1-PG independent connections reconstruct finalized history after restart",
  { skip: disabled },
  async () =>
    withFixture(async (f) => {
      const s = await f.sessions.create(f.A);
      await f.conversation.startTurn(f.A, s.id, {
        requestId: "durable",
        input: "数据库重启后还记得吗？",
      });
      await f.conversation.finishTurn(f.A, s.id, {
        requestId: "durable",
        status: "completed",
        output: "记得",
      });
      const secondDb = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 2 });
      try {
        await secondDb.migrate();
        const secondSessions = new PgSessionRepository(secondDb);
        const secondConversation = new PgConversationStore(secondDb, secondSessions);
        assert.equal((await secondSessions.get(f.A, s.id)).id, s.id);
        assert.deepEqual(
          (await secondConversation.getCompletedHistory(f.A, s.id)).map((v) => v.content),
          ["数据库重启后还记得吗？", "记得"],
        );
        const retry = await secondConversation.startTurn(f.A, s.id, {
          requestId: "durable",
          input: "数据库重启后还记得吗？",
        });
        assert.equal(retry.created, false);
      } finally {
        await secondDb.close();
      }
    }),
);

test("M1-PG user text is data, not SQL", { skip: disabled }, async () =>
  withFixture(async (f) => {
    const s = await f.sessions.create(f.A);
    const malicious = "'); DELETE FROM users; --";
    await f.conversation.startTurn(f.A, s.id, { requestId: "sql-injection", input: malicious });
    await f.conversation.finishTurn(f.A, s.id, {
      requestId: "sql-injection",
      status: "completed",
      output: malicious,
    });
    const ms = (await f.conversation.listMessages(f.A, s.id)).items;
    assert.equal(ms[0]?.content, malicious);
    assert.equal(ms[1]?.content, malicious);
    assert.equal((await f.sessions.get(f.A, s.id)).userId, f.A.userId);
  }),
);
