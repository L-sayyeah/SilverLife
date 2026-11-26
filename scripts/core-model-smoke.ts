import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../src/app/chat-application.ts";

// Explicit live-model check; synthetic owner, test DB, no MCP/Embedding.
loadProjectEnv();
const config = readTestDatabaseOptions(),
  owner = `b5_live_${randomUUID()}`;
const memory = await preparePersistentMemory(config, owner);
const app = new ChatApplication({
  memory: async () => memory,
  factory: prepareRuntimeFactory({ offline: true, demoReminders: false }),
});
let stage = "setup";
const samples: { task: string; ok: boolean; elapsedMs: number; errorCode?: string }[] = [];
async function measure(task: string, run: () => Promise<void>) {
  stage = task;
  const started = performance.now();
  try {
    await run();
    samples.push({ task, ok: true, elapsedMs: Math.round(performance.now() - started) });
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message)
        ? error.message
        : "CORE_ASSERTION_OR_SERVICE_FAILURE";
    samples.push({
      task,
      ok: false,
      elapsedMs: Math.round(performance.now() - started),
      errorCode: code,
    });
    process.exitCode = 1;
  }
}
try {
  const source = (await app.createSession({ persistent: true, consent: true })).id;
  async function chat(session: string, input: string) {
    const events: ChatEvent[] = [];
    await app.chat(session, { input, requestId: randomUUID() }, (e) => events.push(e));
    const done = events.find((e) => e.type === "done");
    assert.ok(done?.status === "completed", "LIVE_CORE_TURN_NOT_COMPLETED");
    return done;
  }
  await measure("save_preference", async () => {
    await chat(source, "请记住我的饮食偏好：不吃香菜。这是合成测试。");
    const action = (await app.agendaActions(source)).items.find(
      (a) => a.toolName === "createPreference" && a.status === "pending",
    );
    assert.ok(action, "LIVE_PREFERENCE_DRAFT_MISSING");
    assert.equal((await app.profiles()).items.length, 0);
    assert.ok("kind" in action.preview && action.preview.kind === "preference");
    assert.ok("text" in action.preview && action.preview.text.includes("不吃香菜"));
    await app.confirmAgendaAction(action.id, action.version);
    assert.equal((await app.profiles()).items.length, 1);
  });
  await measure("ordinary_chat", async () => {
    const id = (await app.createSession({ persistent: true, consent: true })).id;
    const done = await chat(id, "请用一句话向我问好。");
    assert.match(done.text, /你好|您好|早上好|晚上好|下午好|问好|好呀|好啊/u);
    assert.equal((await app.agendaActions(id)).items.length, 0);
  });
  await measure("create_reminder", async () => {
    const id = (await app.createSession({ persistent: true, consent: true })).id;
    await chat(id, "请设一个提醒：明天上午9点提醒我给阳台花浇水。");
    const action = (await app.agendaActions(id)).items.find((item) => item.status === "pending");
    assert.ok(action, "LIVE_REMINDER_DRAFT_MISSING");
    assert.equal((await app.confirmAgendaAction(action.id, action.version)).status, "completed");
    const result = await memory.db.query("SELECT 1 FROM reminder_jobs WHERE user_id=$1", [owner]);
    assert.equal(result.rowCount, 1, "LIVE_REMINDER_NOT_STORED");
  });
  stage = "seed synthetic history";
  // M1 seed has no provider dependency or real private history.
  const requestId = randomUUID();
  await memory.conversations.startTurn(memory.principal, source, {
    requestId,
    input: "合成旧话题：周日准备去公园散步",
    source: "agent",
  });
  await memory.conversations.finishTurn(memory.principal, source, {
    requestId,
    status: "completed",
    output: "合成历史回执",
  });
  const session = (await app.createSession({ persistent: true, consent: true })).id;
  stage = "natural history answer";
  const done = await chat(session, "我们上次聊了什么？请参考已保存的对话。");
  stage = "history query and sources";
  assert.equal(done.metrics?.historyQueries, 1);
  const result = (await app.businessResults(session)).items.find(
    (r) => r.kind === "history_sources",
  );
  assert.ok(result, "LIVE_HISTORY_SOURCES_MISSING");
  assert.ok(
    (await app.businessResult(session, result.id)).historySources?.some((r) =>
      r.content?.includes("公园散步"),
    ),
  );
  stage = "transient history snapshot";
  assert.equal(
    (await memory.contextStore.loadCurrent(memory.principal, session))?.messages.some((m) =>
      m.content?.startsWith("以下是应用读取的记忆资料"),
    ),
    false,
  );
  await measure("delete_memory", async () => {
    await chat(session, "请忘记刚刚保存的不吃香菜这条饮食偏好。");
    const forget = (await app.agendaActions(session)).items.find(
      (a) => a.toolName === "deletePreference" && a.status === "pending",
    );
    assert.ok(forget, "LIVE_FORGET_DRAFT_MISSING");
    await app.confirmAgendaAction(forget.id, forget.version);
    assert.equal((await app.profiles()).items.length, 0);
  });
} catch {
  console.error(
    `[B5 live model] FAILED at: ${stage}. Review provider status and B5 instructions; no private conversation is printed.`,
  );
  process.exitCode = 1;
} finally {
  const times = samples
    .filter((sample) => sample.ok)
    .map((sample) => sample.elapsedMs)
    .sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      samples,
      successRate: samples.length ? times.length / samples.length : null,
      p95ElapsedMs: times.length ? times[Math.ceil(0.95 * times.length) - 1] : null,
    }),
  );
  await app.close();
  const cleanup = new PgMemoryDatabase(config);
  try {
    await cleanup.query("DELETE FROM users WHERE id=$1", [owner]);
  } finally {
    await cleanup.close();
  }
}
