import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../../src/memory/persistence/conversation-store.ts";
import { PgAgentContextStore } from "../../src/memory/persistence/context-store.ts";
import { PersistentConversationService } from "../../src/memory/manager.ts";
import { prepareAgentContext, type StoredAgentMessage } from "../../src/memory/context/types.ts";
import { MemoryAccessError } from "../../src/memory/persistence/types.ts";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { migrateM1 } from "../../src/memory/persistence/migrations.ts";
import { AgentRuntime } from "../../src/agent/runtime.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

loadProjectEnv();
const databaseOptions = readTestDatabaseOptions();
const skip = false;

async function fixture() {
  const db = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 4 });
  await db.migrate();
  const sessions = new PgSessionRepository(db);
  const conversation = new PgConversationStore(db, sessions, { leaseSeconds: 30 });
  const context = new PgAgentContextStore(db, sessions);
  const a = { userId: `m2_${randomUUID()}` };
  const b = { userId: `m2_${randomUUID()}` };
  await sessions.registerUser(a.userId);
  await sessions.registerUser(b.userId);
  const session = await sessions.create(a, "M2 test");
  return {
    db,
    sessions,
    conversation,
    context,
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
const reply = <TState>(
  input: string,
  history: StoredAgentMessage[],
  state: TState,
  out: string,
) => ({
  status: "completed",
  text: out,
  contextState: state,
  messages: [
    { role: "system" as const, content: "trusted" },
    ...history,
    { role: "user" as const, content: input },
    { role: "assistant" as const, content: out },
  ],
});

test("M2-PG: long history is retained as whole recent turns with a rebased summary cursor", async () =>
  run(async (f) => {
    const messages: StoredAgentMessage[] = Array.from({ length: 256 }, (_, i) => [
      { role: "user" as const, content: `fixture input ${i}` },
      { role: "assistant" as const, content: `fixture answer ${i}` },
    ]).flat();
    await f.conversation.startTurn(f.a, f.session.id, {
      requestId: "seed",
      input: "fixture input 255",
    });
    await f.conversation.finishTurn(
      f.a,
      f.session.id,
      {
        requestId: "seed",
        status: "completed",
        output: "fixture answer 255",
      },
      {
        contextStore: f.context,
        contextSnapshot: prepareAgentContext(
          messages,
          { summary: "Synthetic older conversation", compactedTurnCount: 250 },
          "fixture input 255",
          "fixture answer 255",
        ),
      },
    );
    const service = new PersistentConversationService(
      f.sessions,
      f.conversation,
      new AgentRuntime(
        {
          async generate() {
            return { type: "final", content: "continued" };
          },
        },
        new ToolRegistry(),
      ),
      { contextStore: f.context },
    );
    assert.equal(
      (await service.answer(f.a, f.session.id, "next", "continue")).turn.status,
      "completed",
    );
    const stored = await f.context.loadCurrent(f.a, f.session.id);
    assert.equal(stored?.messages.length, 14);
    assert.equal(stored?.messages[0]?.content, "fixture input 250");
    assert.deepEqual(stored?.contextState, {
      summary: "Synthetic older conversation",
      compactedTurnCount: 0,
    });
    assert.equal((await f.conversation.getCompletedHistory(f.a, f.session.id)).length, 4);
  }));

test("M2-PG: oversized current tool trace still commits M1 and restores its visible answer through a new pool", async () =>
  run(async (f) => {
    const service = new PersistentConversationService(
      f.sessions,
      f.conversation,
      {
        async run(input) {
          return {
            status: "completed",
            text: "source-backed fixture answer",
            contextState: { summary: null, compactedTurnCount: 0 },
            messages: [
              { role: "user", content: input },
              {
                role: "assistant",
                content: null,
                toolCalls: [
                  { id: "a", name: "fixture", argumentsJson: "{}" },
                  { id: "b", name: "fixture", argumentsJson: "{}" },
                ],
              },
              { role: "tool", toolCallId: "a", name: "fixture", content: "中".repeat(100_000) },
              { role: "tool", toolCallId: "b", name: "fixture", content: "中".repeat(100_000) },
              { role: "assistant", content: "source-backed fixture answer" },
            ],
          };
        },
      },
      { contextStore: f.context },
    );
    const first = await service.answer(f.a, f.session.id, "large", "large fixture input");
    assert.equal(first.turn.status, "completed");
    const expected = [
      { role: "user", content: "large fixture input" },
      { role: "assistant", content: "source-backed fixture answer" },
    ];
    assert.deepEqual((await f.context.loadCurrent(f.a, f.session.id))?.messages, expected);
    assert.deepEqual(
      (await f.conversation.getCompletedHistory(f.a, f.session.id)).map(({ role, content }) => ({
        role,
        content,
      })),
      expected,
    );
    const db = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 2 });
    try {
      const sessions = new PgSessionRepository(db);
      const conversation = new PgConversationStore(db, sessions);
      const context = new PgAgentContextStore(db, sessions);
      const runtime = new AgentRuntime(
        {
          async generate(messages) {
            assert.deepEqual(messages.filter((m) => m.role !== "system").slice(0, 2), expected);
            return { type: "final", content: "restored" };
          },
        },
        new ToolRegistry(),
      );
      const restored = new PersistentConversationService(sessions, conversation, runtime, {
        contextStore: context,
      });
      assert.equal(
        (await restored.answer(f.a, f.session.id, "after-restart", "continue")).turn.status,
        "completed",
      );
      assert.equal((await context.loadCurrent(f.a, f.session.id))?.revision, 2);
    } finally {
      await db.close();
    }
  }));

test("M2-PG: latest schema remains compatible with M2 and idempotent", { skip }, async () =>
  run(async (f) => {
    await f.db.migrate();
    const version = await f.db.query<{ version: number }>(
      "SELECT MAX(version) as version FROM silverlife_schema_migrations",
    );
    assert.equal(version.rows[0]?.version, 4);
  }),
);

test("M2-PG: upgrade an isolated v1 schema while retaining M1 conversation", async () => {
  const admin = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 1 });
  const schema = `m2_upgrade_${randomUUID().replaceAll("-", "")}`;
  if (!/^m2_upgrade_[a-f0-9]{32}$/.test(schema)) throw new Error("INVALID_TEST_SCHEMA");
  let isolated: PgMemoryDatabase | undefined;
  let created = false;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    const isolatedOptions = {
      ...databaseOptions,
      options: `-c search_path=${schema}`,
      maxConnections: 2,
    };
    if (databaseOptions.connectionString) {
      const endpoint = new URL(databaseOptions.connectionString);
      endpoint.searchParams.set("options", isolatedOptions.options);
      isolatedOptions.connectionString = endpoint.toString();
    }
    isolated = new PgMemoryDatabase(isolatedOptions);
    await migrateM1(isolated);
    const sessions = new PgSessionRepository(isolated);
    const conversations = new PgConversationStore(isolated, sessions);
    const p = { userId: `upgrade_${randomUUID()}` };
    await sessions.registerUser(p.userId);
    const session = await sessions.create(p);
    await conversations.startTurn(p, session.id, { requestId: "v1", input: "before upgrade" });
    await conversations.finishTurn(p, session.id, {
      requestId: "v1",
      status: "completed",
      output: "retained",
    });
    await isolated.migrate();
    await isolated.migrate();
    assert.deepEqual(
      (await conversations.getCompletedHistory(p, session.id)).map((m) => m.content),
      ["before upgrade", "retained"],
    );
    const context = new PgAgentContextStore(isolated, sessions);
    assert.equal(await context.loadCurrent(p, session.id), undefined);
    const service = new PersistentConversationService(
      sessions,
      conversations,
      new AgentRuntime(
        {
          async generate() {
            return { type: "final", content: "after upgrade" };
          },
        },
        new ToolRegistry(),
      ),
      { contextStore: context },
    );
    await service.answer(p, session.id, "v2", "continue");
    assert.equal((await context.loadCurrent(p, session.id))?.messages.length, 4);
  } finally {
    try {
      await isolated?.close();
      if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.close();
    }
  }
});

test("M2-PG: restart restores full context and summary", { skip }, async () =>
  run(async (f) => {
    let calls = 0;
    const service = new PersistentConversationService(
      f.sessions,
      f.conversation,
      {
        async run(input, history, opts) {
          calls++;
          if (calls === 1) {
            assert.equal(history.length, 0);
            assert.equal(opts?.contextState, undefined);
          }
          if (calls === 2) {
            assert.deepEqual(
              history.map((m) => m.role),
              ["user", "assistant"],
            );
            assert.deepEqual(opts?.contextState, {
              summary: "User prefers concise replies",
              compactedTurnCount: 0,
            });
          }
          const state = { summary: "User prefers concise replies", compactedTurnCount: 0 };
          return reply(input, history, state, `回答${calls}`);
        },
      },
      { contextStore: f.context },
    );
    await service.answer(f.a, f.session.id, "id1", "请简短回答");
    const secondDb = new PgMemoryDatabase({ ...databaseOptions, maxConnections: 2 });
    try {
      const store = new PgAgentContextStore(secondDb, new PgSessionRepository(secondDb));
      const restored = await store.loadCurrent<{ summary: string; compactedTurnCount: number }>(
        f.a,
        f.session.id,
      );
      assert.equal(restored?.messages.length, 2);
      assert.equal(restored?.revision, 1);
    } finally {
      await secondDb.close();
    }
    await service.answer(f.a, f.session.id, "id2", "继续");
    assert.equal((await f.context.loadCurrent(f.a, f.session.id))?.revision, 2);
  }),
);

test("M2-PG: tool calls/results persist with pairing", { skip }, async () =>
  run(async (f) => {
    const inText = "查天气",
      out = "晴天";
    const msg = [
      { role: "user" as const, content: inText },
      {
        role: "assistant" as const,
        content: null,
        toolCalls: [{ id: "call1", name: "maps_weather", argumentsJson: '{"city":"北京"}' }],
      },
      { role: "tool" as const, toolCallId: "call1", name: "maps_weather", content: '{"ok":true}' },
      { role: "assistant" as const, content: out },
    ];
    await f.conversation.startTurn(f.a, f.session.id, { requestId: "a", input: inText });
    await f.conversation.finishTurn(
      f.a,
      f.session.id,
      { requestId: "a", status: "completed", output: out },
      {
        contextStore: f.context,
        contextSnapshot: prepareAgentContext(msg, { summary: "route resolved" }, inText, out),
      },
    );
    const stored = await f.context.loadCurrent(f.a, f.session.id);
    assert.deepEqual(stored?.messages, msg);
  }),
);

test("M2-PG: no cross-user access to context", { skip }, async () =>
  run(async (f) => {
    await assert.rejects(f.context.loadCurrent(f.b, f.session.id), MemoryAccessError);
  }),
);

test("M2-PG: invalid snapshot rolls back final message and turn status", { skip }, async () =>
  run(async (f) => {
    await f.conversation.startTurn(f.a, f.session.id, { requestId: "t", input: "x" });
    await assert.rejects(
      f.conversation.finishTurn(
        f.a,
        f.session.id,
        { requestId: "t", status: "completed", output: "ok" },
        {
          contextStore: f.context,
          contextSnapshot: {
            messages: [{ role: "tool", toolCallId: "z", name: "m", content: "?" }],
            contextState: {},
          },
        },
      ),
      /CONTEXT/,
    );
    assert.equal((await f.conversation.getTurn(f.a, f.session.id, "t"))?.status, "pending");
    assert.deepEqual(
      (await f.conversation.listMessages(f.a, f.session.id)).items.map((x) => x.role),
      ["user"],
    );
  }),
);

test("M2-PG: failure after writing snapshot rolls back reply, sequence and snapshot together", async () =>
  run(async (f) => {
    await f.conversation.startTurn(f.a, f.session.id, { requestId: "atomic", input: "x" });
    const failing = new PgAgentContextStore(f.db, f.sessions);
    const save = failing.saveCommittedTurn.bind(failing);
    failing.saveCommittedTurn = async (...args) => {
      await save(...args);
      throw new Error("INJECTED_AFTER_CONTEXT_WRITE");
    };
    await assert.rejects(
      f.conversation.finishTurn(
        f.a,
        f.session.id,
        { requestId: "atomic", status: "completed", output: "ok" },
        {
          contextStore: failing,
          contextSnapshot: prepareAgentContext(
            [
              { role: "user", content: "x" },
              { role: "assistant", content: "ok" },
            ],
            {},
            "x",
            "ok",
          ),
        },
      ),
      /INJECTED_AFTER_CONTEXT_WRITE/,
    );
    assert.equal((await f.conversation.getTurn(f.a, f.session.id, "atomic"))?.status, "pending");
    assert.deepEqual(
      (await f.conversation.listMessages(f.a, f.session.id)).items.map((m) => m.role),
      ["user"],
    );
    assert.equal(await f.context.loadCurrent(f.a, f.session.id), undefined);
    const seq = await f.db.query<{ next_seq: string }>(
      "SELECT next_seq FROM sessions WHERE id=$1",
      [f.session.id],
    );
    assert.equal(Number(seq.rows[0].next_seq), 1);
  }));

test("M2-PG: snapshots must represent the exact committed input and reply", async () =>
  run(async (f) => {
    await f.conversation.startTurn(f.a, f.session.id, {
      requestId: "bound",
      input: "actual input",
    });
    await assert.rejects(
      f.conversation.finishTurn(
        f.a,
        f.session.id,
        { requestId: "bound", status: "completed", output: "actual output" },
        {
          contextStore: f.context,
          contextSnapshot: prepareAgentContext(
            [
              { role: "user", content: "different input" },
              { role: "assistant", content: "different output" },
            ],
            {},
            "different input",
            "different output",
          ),
        },
      ),
      /CONTEXT_CURRENT_USER_MISMATCH/,
    );
    assert.equal((await f.conversation.getTurn(f.a, f.session.id, "bound"))?.status, "pending");
  }));

test("M2-PG: a subsequent M1-only turn invalidates older context", { skip }, async () =>
  run(async (f) => {
    await f.conversation.startTurn(f.a, f.session.id, { requestId: "agent", input: "a" });
    await f.conversation.finishTurn(
      f.a,
      f.session.id,
      { requestId: "agent", status: "completed", output: "b" },
      {
        contextStore: f.context,
        contextSnapshot: prepareAgentContext(
          [
            { role: "user", content: "a" },
            { role: "assistant", content: "b" },
          ],
          {},
          "a",
          "b",
        ),
      },
    );
    assert.ok(await f.context.loadCurrent(f.a, f.session.id));
    await f.conversation.startTurn(f.a, f.session.id, {
      requestId: "workflow",
      input: "c",
      source: "workflow",
    });
    await f.conversation.finishTurn(f.a, f.session.id, {
      requestId: "workflow",
      status: "completed",
      output: "d",
    });
    assert.equal(await f.context.loadCurrent(f.a, f.session.id), undefined);
  }),
);

test("M2-PG: cancelled result does not overwrite last good context", { skip }, async () =>
  run(async (f) => {
    const svc = new PersistentConversationService(
      f.sessions,
      f.conversation,
      {
        async run(input, prev) {
          return reply(input, prev, { summary: "safe" }, "done");
        },
      },
      { contextStore: f.context },
    );
    await svc.answer(f.a, f.session.id, "r1", "hello");
    const saved = await f.context.loadCurrent(f.a, f.session.id);
    await f.conversation.startTurn(f.a, f.session.id, { requestId: "cancel", input: "bye" });
    await f.conversation.finishTurn(f.a, f.session.id, {
      requestId: "cancel",
      status: "cancelled",
      errorCode: "ABORT",
    });
    const next = await f.context.loadCurrent(f.a, f.session.id);
    assert.equal(next?.revision, saved?.revision);
  }),
);

test("M2-PG: deleting session cascades snapshot", { skip }, async () =>
  run(async (f) => {
    const svc = new PersistentConversationService(
      f.sessions,
      f.conversation,
      {
        async run(input, prev) {
          return reply(input, prev, {}, "OK");
        },
      },
      { contextStore: f.context },
    );
    await svc.answer(f.a, f.session.id, "1", "test");
    await f.sessions.delete(f.a, f.session.id);
    const r = await f.db.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM agent_context_snapshots WHERE session_id=$1",
      [f.session.id],
    );
    assert.equal(Number(r.rows[0]?.n), 0);
  }),
);
