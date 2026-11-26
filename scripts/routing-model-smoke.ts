import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../src/app/chat-application.ts";
import { planningFixture } from "../tests/helpers/planning-fixture.ts";

// Real configured LLM, synthetic test owner/records and fake MCP. No production data or Embedding.
loadProjectEnv();
const config = readTestDatabaseOptions(),
  owner = `routing_live_${randomUUID()}`;
const memory = await preparePersistentMemory(config, owner),
  remote = planningFixture();
const app = new ChatApplication({
  memory: async () => memory,
  factory: prepareRuntimeFactory({
    offline: true,
    semanticRouting: true,
    demoReminders: false,
    mcpSetup: remote.setup,
  }),
});
let stage = "ordinary chat";
try {
  const s = (await app.createSession({ persistent: true, consent: true })).id;
  async function chat(input: string, session = s) {
    const events: ChatEvent[] = [];
    await app.chat(session, { input, requestId: randomUUID() }, (e) => events.push(e));
    const done = events.find((e) => e.type === "done");
    assert.ok(done?.status === "completed", "ROUTING_LIVE_TURN_INCOMPLETE");
    return done;
  }
  const hello = await chat("你好，陪我聊聊，今天心情不错。");
  assert.equal(hello.metrics?.modelCalls, 1);
  assert.equal(hello.metrics?.toolCalls, 0);
  stage = "missing unit clarification";
  const clarification = await chat("记录今天睡了7，单位等我补充。");
  assert.equal(clarification.metrics?.modelCalls, 0);
  stage = "recipe tool and MCP projection";
  await chat("帮我查询西红柿炒鸡蛋的菜谱，只查询，不用保存。");
  assert.ok(
    (await app.businessResults(s)).items.some((r) => r.kind === "recipes"),
    "ROUTING_LIVE_RECIPE_MISSING",
  );
  assert.ok(remote.calls.length > 0);
  stage = "hybrid classification and actual compound tool execution";
  const compoundSession = (await app.createSession({ persistent: true, consent: true })).id;
  const compound = await chat(
    "请查西红柿炒鸡蛋的菜谱，再添加一条备忘录：买鸡蛋，先给我确认卡。",
    compoundSession,
  );
  stage = "compound classifier count";
  assert.equal(compound.metrics?.routerModelCalls, 1);
  // A deferred write is a proposal, not an executed tool. Verify both artifacts
  // rather than requiring two executions before the user's confirmation.
  stage = "compound actual recipe result";
  assert.ok(
    (await app.businessResults(compoundSession)).items.some((r) => r.kind === "recipes"),
    "ROUTING_LIVE_COMPOUND_RECIPE_MISSING",
  );
  const card = (await app.agendaActions(compoundSession)).items.find(
    (a) => a.toolName === "createNote" && a.status === "pending",
  );
  stage = "compound confirmation draft";
  assert.ok(card, "ROUTING_LIVE_NOTE_DRAFT_MISSING");
  assert.equal((await app.notes()).items.length, 0);
  await app.cancelAgendaAction(card.id, card.version);
  stage = "explicit workflow and unrelated chat";
  await chat("请启动出行规划流程，安排去北京故宫的行程，起点和交通方式我稍后补充。");
  const task = (await app.businessResults(s)).tasks[0];
  assert.ok(task, "ROUTING_LIVE_TASK_MISSING");
  await chat("你好，先陪我聊聊今天开心的事情。");
  assert.equal((await app.businessResults(s)).tasks[0]?.revision, task.revision);
  stage = "natural task control";
  const pause = await chat("暂停出行任务");
  assert.equal(pause.metrics?.modelCalls, 0);
  assert.equal((await app.businessResults(s)).tasks[0]?.paused, true);
  assert.equal(
    (await app.agendaActions(s)).items.some((a) => a.status === "pending"),
    false,
  );
  console.log(
    "[Routing live model] PASS: chat, local clarification, actual recipe tool, conditional semantic classification plus compound tools/confirmation, explicit workflow, topic switch and natural pause. Synthetic MCP; no Embedding or production data.",
  );
} catch {
  console.error(
    `[Routing live model] FAILED at: ${stage}. No input, provider payload or credentials printed.`,
  );
  process.exitCode = 1;
} finally {
  await app.close();
  const cleanup = new PgMemoryDatabase(config);
  try {
    await cleanup.query("DELETE FROM users WHERE id=$1", [owner]);
  } finally {
    await cleanup.close();
  }
}
