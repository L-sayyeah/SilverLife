import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../../src/app/chat-application.ts";
import { HealthRepository } from "../../src/domains/health/repository.ts";
import { AgendaService } from "../../src/domains/agenda/service.ts";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { PgMemoryIntegrityInspector } from "../../src/memory/reliability/integrity.ts";
import { healthProvider } from "../helpers/health-provider.ts";
import { normalizeHealth } from "../../src/domains/health/normalize.ts";

loadProjectEnv();
const config = readTestDatabaseOptions(),
  owner = `b4_${randomUUID()}`,
  other = `b4_other_${randomUUID()}`;
let memory: Awaited<ReturnType<typeof preparePersistentMemory>>,
  app: ChatApplication,
  session: string;
const query = { metric: "blood_pressure" as const, from: "2026-10-01", to: "2026-10-24" };
const args = {
  metric: "blood_pressure",
  reading: "130/80",
  unit: "mmHg",
  dateExpression: "2026-10-23",
  note: "合成测试记录",
};
const ctx = (input = "2026-10-23记录血压130/80 mmHg") => ({
  sessionId: session,
  requestId: randomUUID(),
  input,
  referenceAt: "2026-10-24T06:00:00.000Z",
  timeZone: "Asia/Shanghai",
});
before(async () => {
  memory = await preparePersistentMemory(config, owner);
  memory.agenda = new AgendaService(memory.db, owner, () => new Date("2026-10-24T06:00:00.000Z"));
  await memory.sessions.registerUser(other);
  app = new ChatApplication({
    memory: async () => memory,
    factory: prepareRuntimeFactory({
      provider: healthProvider,
      offline: true,
      demoReminders: false,
    }),
    clock: () => new Date("2026-10-24T06:00:00.000Z"),
  });
  session = (await app.createSession({ persistent: true, consent: true })).id;
});
after(async () => {
  await app.close();
  const db = new PgMemoryDatabase(config);
  try {
    await db.query("DELETE FROM users WHERE id=ANY($1::text[])", [[owner, other]]);
  } finally {
    await db.close();
  }
});
const chat = async (input: string) => {
  const events: ChatEvent[] = [];
  await app.chat(session, { input, requestId: randomUUID() }, (e) => events.push(e));
  return events;
};
test("B4 Runtime defers sensitive writes; cancellation has no record and confirmed retries commit once", async () => {
  await chat("记录血压130/80 mmHg，2026-10-23");
  let a = (await app.agendaActions(session)).items.find((a) => a.status === "pending")!;
  assert.equal(a.toolName, "createHealthRecord");
  assert.equal((await memory.health.list(query)).items.length, 0);
  await app.cancelAgendaAction(a.id, a.version);
  assert.equal((await memory.health.list(query)).items.length, 0);
  await chat("记录血压130/80 mmHg，2026-10-23");
  a = (await app.agendaActions(session)).items.find((a) => a.status === "pending")!;
  const results = await Promise.all([
    app.confirmAgendaAction(a.id, a.version),
    app.confirmAgendaAction(a.id, a.version),
  ]);
  assert.equal(results[0].result?.resourceId, results[1].result?.resourceId);
  assert.equal((await memory.health.list(query)).items.length, 1);
  await chat("我担心血压，随便聊聊");
  assert.equal((await memory.health.list(query)).items.length, 1);
});
test("B4 rejects guessed units/time/context and owner arguments before creating drafts", async () => {
  await assert.rejects(
    () => memory.agenda.createDraft("createHealthRecord", args, ctx("记录2026-10-23血压130/80")),
    /HEALTH_UNIT_REQUIRED/,
  );
  await assert.rejects(
    () =>
      memory.agenda.createDraft(
        "createHealthRecord",
        { ...args, measurementContext: "resting" },
        ctx(),
      ),
    /HEALTH_CONTEXT_REQUIRED/,
  );
  await assert.rejects(
    () => memory.agenda.createDraft("createHealthRecord", { ...args, time: "09:00" }, ctx()),
    /HEALTH_TIME_EVIDENCE_REQUIRED/,
  );
  await assert.rejects(
    () => memory.agenda.createDraft("createHealthRecord", { ...args, owner: other }, ctx()),
    /INVALID_HEALTH_INPUT/,
  );
});
test("B4 trends reference live records; stale edits conflict, deletion removes points and action bodies", async () => {
  await chat("查看血压趋势");
  const result = (await app.businessResults(session)).items.find((r) => r.kind === "health_trend")!;
  const saved = await memory.db.query<{ data: Record<string, unknown> }>(
    "SELECT data FROM business_results WHERE user_id=$1 AND id=$2",
    [owner, result.id],
  );
  assert.equal("points" in saved.rows[0]!.data, false);
  const record = (await memory.health.list(query)).items[0]!;
  const a = await memory.agenda.createDraft(
    "updateHealthRecord",
    { id: record.id, expectedVersion: record.version, reading: "128/78" },
    ctx("把读数改成128/78"),
  );
  const b = await memory.agenda.createDraft(
    "updateHealthRecord",
    { id: record.id, expectedVersion: record.version, reading: "126/76" },
    ctx("改成126/76"),
  );
  await app.confirmAgendaAction(a.id, a.version);
  assert.equal((await app.confirmAgendaAction(b.id, b.version)).status, "conflict");
  let hydrated = await app.businessResult(session, result.id);
  assert.equal(hydrated.healthTrend!.groups[0]!.points[0]!.data.reading, "128/78");
  const current = await memory.health.get(record.id);
  const del = await memory.agenda.createDraft(
    "deleteHealthRecord",
    { id: record.id, expectedVersion: current.version },
    ctx("删除这条健康记录"),
  );
  await app.confirmAgendaAction(del.id, del.version);
  hydrated = await app.businessResult(session, result.id);
  assert.equal(hydrated.healthTrend!.count, 0);
  await assert.rejects(() => memory.health.get(record.id), /HEALTH_NOT_FOUND/);
  const copies = await memory.db.query(
    "SELECT args,preview,before_data FROM action_requests WHERE user_id=$1 AND (result->>'resourceId'=$2 OR args->>'id'=$2)",
    [owner, record.id],
  );
  for (const row of copies.rows) {
    assert.deepEqual(row.args, {});
    assert.deepEqual(row.preview, {});
    assert.equal(row.before_data, null);
  }
});
test("B4 separates units, measurement context and source; owner isolation, pagination and date validation", async () => {
  for (const [reading, unit, measurementContext, source, evidence] of [
    ["5.8", "mmol/L", "fasting", "user_report", "空腹"],
    ["6.1", "mmol/L", "post_meal_2h", "user_report", "餐后2小时"],
    ["105", "mg/dL", "fasting", "user_report", "空腹"],
    ["5.9", "mmol/L", "fasting", "medical_report", "空腹检查报告"],
  ]) {
    const a = await memory.agenda.createDraft(
      "createHealthRecord",
      {
        metric: "blood_glucose",
        reading,
        unit,
        dateExpression: "2026-10-23",
        measurementContext,
        source,
      },
      ctx(`2026-10-23 ${reading} ${unit} ${evidence}`),
    );
    await app.confirmAgendaAction(a.id, a.version);
  }
  const q = { ...query, metric: "blood_glucose" as const };
  assert.equal((await memory.health.trend(q)).groups.length, 4);
  const otherRepo = new HealthRepository(memory.db, other);
  assert.equal((await otherRepo.list(q)).items.length, 0);
  const record = (await memory.health.list(q)).items[0]!;
  await assert.rejects(() => otherRepo.get(record.id), /HEALTH_NOT_FOUND/);
  await assert.rejects(
    () =>
      new AgendaService(memory.db, other).createDraft(
        "deleteHealthRecord",
        { id: record.id, expectedVersion: record.version },
        ctx(),
      ),
    /AGENDA_REQUIRES_SAVED_SESSION/,
  );
  await assert.rejects(
    () => memory.health.trend({ ...q, from: "2025-01-01" }),
    /INVALID_DATE_RANGE/,
  );
  // Pagination cursor must not repeat the first returned row.
  const page = await memory.health.list(q);
  const next = await memory.health.list({ ...q, cursor: page.items[0]!.id });
  assert.equal(
    next.items.some((r) => r.id === page.items[0]!.id),
    false,
  );
  const weight = await memory.agenda.createDraft(
    "createHealthRecord",
    { metric: "weight", reading: "65", unit: "kg", dateExpression: "2026-10-22" },
    ctx("保存2026-10-22体重65kg"),
  );
  const savedWeight = await app.confirmAgendaAction(weight.id, weight.version);
  const all = await memory.health.list({ from: query.from, to: query.to });
  assert.equal(all.items.length, 5);
  assert.equal(all.items.at(-1)!.data.metric, "weight");
  assert.equal((await memory.health.list({ ...query, metric: "weight" })).items.length, 1);
  assert.equal(
    (await otherRepo.list({ from: query.from, to: query.to, cursor: all.items[0]!.id })).items
      .length,
    0,
  );
  const deletion = await memory.agenda.createDraft(
    "deleteHealthRecord",
    { id: savedWeight.result!.resourceId, expectedVersion: 1 },
    ctx("删除合成体重记录"),
  );
  await app.confirmAgendaAction(deletion.id, deletion.version);
});
test("B4 explicit follow-up reminders reuse confirmed calendar and the existing job scheduler", async () => {
  await chat("设置复诊提醒：2026-11-01上午9点，提前60分钟提醒我");
  const a = (await app.agendaActions(session)).items.find(
    (a) => a.status === "pending" && a.toolName === "createCalendarEvent",
  )!;
  assert.ok(a);
  const before = await memory.db.query("SELECT id FROM reminder_jobs WHERE user_id=$1", [owner]);
  assert.equal(before.rows.length, 0);
  const completed = await app.confirmAgendaAction(a.id, a.version);
  const jobs = await memory.db.query<{ event_id: string }>(
    "SELECT event_id FROM reminder_jobs WHERE user_id=$1",
    [owner],
  );
  assert.equal(jobs.rows.length, 1);
  assert.equal(jobs.rows[0]!.event_id, completed.result!.resourceId);
  assert.equal((await memory.health.trend({ ...query, metric: "blood_glucose" })).count, 4);
});
test("B4 bounded lists paginate and an oversized trend is rejected instead of silently clipped", async () => {
  const prefix = `b4bulk-${randomUUID()}-`,
    data = normalizeHealth("createHealthRecord", args, ctx()).preview;
  // Synthetic boundary data only; confirmation behavior is exercised above through the real Runtime.
  await memory.db.query(
    "INSERT INTO health_records(id,user_id,data) SELECT $1||lpad(n::text,3,'0'),$2,$3::jsonb FROM generate_series(1,501) AS n",
    [prefix, owner, JSON.stringify(data)],
  );
  try {
    const first = await memory.health.list(query);
    assert.equal(first.items.length, 50);
    assert.ok(first.nextCursor);
    const next = await memory.health.list({ ...query, cursor: first.nextCursor });
    assert.equal(next.items.length, 50);
    assert.equal(
      next.items.some((p) => first.items.some((q) => q.id === p.id)),
      false,
    );
    await assert.rejects(() => memory.health.trend(query), /HEALTH_TREND_TOO_LARGE/);
  } finally {
    await memory.db.query(
      "DELETE FROM health_records WHERE user_id=$1 AND left(id,length($2))=$2",
      [owner, prefix],
    );
  }
});
test("B4 restart, curated knowledge, export, integrity and account purge include health records", async () => {
  const restarted = new PgMemoryDatabase(config);
  try {
    const restored = new HealthRepository(restarted, owner);
    assert.equal((await restored.trend({ ...query, metric: "blood_glucose" })).count, 4);
  } finally {
    await restarted.close();
  }
  await chat("查看科普");
  const r = (await app.businessResults(session)).items.find((r) => r.kind === "health_knowledge")!;
  const full = await app.businessResult(session, r.id);
  assert.equal(full.data.kind, "health_knowledge");
  const exported = await memory.exporter.exportMyData(memory.principal);
  assert.equal(exported.health!.records.length, 4);
  assert.ok(exported.messages.length > 0);
  const report = await new PgMemoryIntegrityInspector(memory.db).inspect();
  assert.equal(report.checks.find((c) => c.code === "INVALID_HEALTH_RECORD")!.count, 0);
  const receipt = await memory.maintenance.purgeMyAccount(memory.principal);
  assert.equal(receipt.deletedHealthRecords, 4);
  assert.equal(
    (await memory.db.query("SELECT 1 FROM health_records WHERE user_id=$1", [owner])).rows.length,
    0,
  );
});
