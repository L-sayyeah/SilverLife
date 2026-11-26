import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../src/app/chat-application.ts";
import { localDate } from "../src/domains/agenda/time.ts";

// Explicit live-model check, synthetic owner and dedicated test DB. No MCP or Embedding calls.
loadProjectEnv();
const config = readTestDatabaseOptions(),
  owner = `b4_live_${randomUUID()}`;
const memory = await preparePersistentMemory(config, owner);
const factory = prepareRuntimeFactory({ offline: true, demoReminders: false });
const app = new ChatApplication({ memory: async () => memory, factory });
let stage = "create draft";
try {
  const session = (await app.createSession({ persistent: true, consent: true })).id;
  async function chat(id: string, input: string) {
    const events: ChatEvent[] = [];
    await app.chat(id, { input, requestId: randomUUID() }, (e) => events.push(e));
    const done = events.find((e) => e.type === "done");
    assert.ok(done && done.status === "completed", "LIVE_HEALTH_TURN_NOT_COMPLETED");
    return events;
  }
  const events = await chat(session, "帮我记录今天的血压130/80 mmHg，这是合成测试记录。");
  assert.ok(
    events.some((e) => e.type === "artifact" && e.kind === "action"),
    "LIVE_HEALTH_DRAFT_MISSING",
  );
  const action = (await app.agendaActions(session)).items.find(
    (a) => a.toolName === "createHealthRecord" && a.status === "pending",
  );
  assert.ok(action, "LIVE_HEALTH_DRAFT_MISSING");
  assert.ok("metric" in action.preview && action.preview.metric === "blood_pressure");
  assert.equal(action.preview.reading, "130/80");
  assert.equal(action.preview.unit, "mmHg");
  const q = {
    metric: "blood_pressure" as const,
    from: localDate(new Date().toISOString(), "Asia/Shanghai"),
    to: localDate(new Date().toISOString(), "Asia/Shanghai"),
  };
  assert.equal((await memory.health.list(q)).items.length, 0);
  stage = "confirmed write and trend";
  const confirmed = await app.confirmAgendaAction(action.id, action.version);
  assert.equal(confirmed.status, "completed");
  assert.equal((await memory.health.list(q)).items.length, 1);
  await chat(session, "请用本条消息中可展开的健康趋势卡，查看今天的血压记录和趋势。");
  const r = (await app.businessResults(session)).items.find((r) => r.kind === "health_trend");
  assert.ok(r, "LIVE_HEALTH_TREND_MISSING");
  assert.equal((await app.businessResult(session, r.id)).healthTrend!.count, 1);
  stage = "missing unit clarification";
  const otherSession = (await app.createSession({ persistent: true, consent: true })).id;
  await chat(otherSession, "帮我记录今天血压130/80，这是合成测试，我不知道单位。");
  assert.equal((await app.agendaActions(otherSession)).items.length, 0, "Unit must not be guessed");
  assert.equal((await memory.health.list(q)).items.length, 1);
  console.log(
    "[B4 live model] PASS: natural-language draft, no record before confirmation, confirmed write, live trend and missing-unit clarification. No MCP/Embedding calls.",
  );
} catch {
  console.error(
    `[B4 live model] FAILED at: ${stage}. Check service status and the health module instructions.`,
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
