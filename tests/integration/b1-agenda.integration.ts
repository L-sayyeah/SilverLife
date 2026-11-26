import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../../src/app/chat-application.ts";
import { AgendaService } from "../../src/domains/agenda/service.ts";
import { migrateDomains } from "../../src/domains/persistence/migrations.ts";
import type { AgendaContext } from "../../src/domains/agenda/types.ts";
loadProjectEnv();
const options = readTestDatabaseOptions();
const owner = `b1_${randomUUID()}`,
  other = `b1_other_${randomUUID()}`;
let memory: Awaited<ReturnType<typeof preparePersistentMemory>>,
  app: ChatApplication,
  sessionId: string;
let time = new Date("2026-10-23T08:00:00.000Z");
const clock = () => new Date(time);
const ctx = (input: string): AgendaContext => ({
  sessionId,
  requestId: randomUUID(),
  input,
  referenceAt: clock().toISOString(),
  timeZone: "Asia/Shanghai",
});
before(async () => {
  const m = await preparePersistentMemory(options, owner);
  memory = { ...m, agenda: new AgendaService(m.db, owner, clock) };
  await memory.sessions.registerUser(other);
  sessionId = (await memory.sessions.create(memory.principal, "B1 test")).id;
  app = new ChatApplication({
    clock,
    memory: async () => memory,
    factory: prepareRuntimeFactory({
      offline: true,
      provider: {
        async generate(messages) {
          if (messages.at(-1)?.role === "tool")
            return { type: "final", content: "请核对卡片，确认后才会保存。" };
          return {
            type: "tool_calls",
            calls: [
              {
                id: randomUUID(),
                name: "createCalendarEvent",
                argumentsJson: JSON.stringify({
                  title: "北海公园游玩",
                  dateExpression: "下周日",
                  location: "北海公园",
                }),
              },
            ],
          };
        },
      },
    }),
  });
});
after(async () => {
  await app?.close();
  await memory?.close();
  const db = new PgMemoryDatabase(options);
  try {
    await db.query("DELETE FROM users WHERE id=ANY($1::text[])", [[owner, other]]);
  } finally {
    await db.close();
  }
});
test("B1 migration is independently repeatable and leaves Memory schema at v4", async () => {
  await migrateDomains(memory.db);
  await migrateDomains(memory.db);
  assert.equal(
    (
      await memory.db.query<{ v: number }>(
        "SELECT max(version) AS v FROM silverlife_schema_migrations",
      )
    ).rows[0]!.v,
    4,
  );
  assert.equal(
    (
      await memory.db.query<{ v: number }>(
        "SELECT max(version) AS v FROM silverlife_domain_migrations",
      )
    ).rows[0]!.v,
    6,
  );
});
test("draft is not a plan; concurrent confirmed requests commit once", async () => {
  const c = ctx("下周日去公园");
  const a = await memory.agenda.createDraft(
    "createCalendarEvent",
    { title: "单次提交", dateExpression: "下周日" },
    c,
  );
  assert.equal((await memory.agenda.listEvents("2026-11-01", "2026-11-01")).items.length, 0);
  const same = await memory.agenda.createDraft(
    "createCalendarEvent",
    { title: "单次提交", dateExpression: "下周日" },
    c,
  );
  assert.equal(a.id, same.id);
  const [one, two] = await Promise.all([
    app.confirmAgendaAction(a.id, a.version),
    app.confirmAgendaAction(a.id, a.version),
  ]);
  assert.equal(one.status, "completed");
  assert.equal(one.result!.resourceId, two.result!.resourceId);
  assert.equal((await memory.agenda.listEvents("2026-11-01", "2026-11-01")).items.length, 1);
});
test("editing replaces authorization and cancel/expiry never creates an event", async () => {
  const a = await memory.agenda.createDraft(
    "createCalendarEvent",
    { title: "可编辑", dateExpression: "明天" },
    ctx("明天"),
  );
  const edited = await app.editAgendaAction(a.id, a.version, {
    title: "修改后的安排",
    time: "09:00",
  });
  assert.equal(edited.version, 2);
  await assert.rejects(app.confirmAgendaAction(a.id, 1), /ACTION_VERSION_CONFLICT/);
  await app.cancelAgendaAction(a.id, 2);
  await assert.rejects(app.confirmAgendaAction(a.id, 2), /ACTION_NOT_PENDING/);
  const exp = await memory.agenda.createDraft(
    "createCalendarEvent",
    { title: "过期", dateExpression: "明天" },
    ctx("明天"),
  );
  time = new Date(time.getTime() + 660_000);
  assert.equal((await app.agendaAction(exp.id)).status, "expired");
  await assert.rejects(app.confirmAgendaAction(exp.id, 1), /ACTION_NOT_PENDING/);
  time = new Date("2026-10-23T08:00:00.000Z");
});
test("owner checks cover drafts, resources and action editing", async () => {
  const a = await memory.agenda.createDraft(
    "createNote",
    { title: "private", content: "private-content" },
    ctx("private-content"),
  );
  const done = await app.confirmAgendaAction(a.id, 1);
  const outsider = new AgendaService(memory.db, other, clock);
  await assert.rejects(outsider.getAction(a.id), /ACTION_NOT_FOUND/);
  await assert.rejects(outsider.getResource("note", done.result!.resourceId), /AGENDA_NOT_FOUND/);
  await assert.rejects(outsider.changeAction(a.id, 1), /ACTION_NOT_FOUND/);
});
test("resource CAS prevents stale changes and deletion clears action body copies", async () => {
  const a = await memory.agenda.createDraft(
    "createNote",
    { title: "购物", content: "unique-delete-body%" },
    ctx("购物"),
  );
  const saved = await app.confirmAgendaAction(a.id, 1);
  const id = saved.result!.resourceId;
  const first = await memory.agenda.createDraft(
    "updateNote",
    { id, expectedVersion: 1, content: "revised" },
    ctx("revised"),
  );
  const stale = await memory.agenda.createDraft(
    "updateNote",
    { id, expectedVersion: 1, content: "stale" },
    ctx("stale"),
  );
  assert.equal((await app.confirmAgendaAction(first.id, 1)).status, "completed");
  assert.equal((await app.confirmAgendaAction(stale.id, 1)).status, "conflict");
  const del = await memory.agenda.createDraft(
    "deleteNote",
    { id, expectedVersion: 2 },
    ctx("删除"),
  );
  await app.confirmAgendaAction(del.id, 1);
  await assert.rejects(memory.agenda.getResource("note", id), /AGENDA_NOT_FOUND/);
  assert.deepEqual((await memory.agenda.getAction(a.id)).preview, {});
});
test("date-only spans use an exclusive end date; search treats wildcards literally", async () => {
  const a = await memory.agenda.createDraft(
    "createCalendarEvent",
    { title: "两天安排", dateExpression: "2026-11-03", endDateExpression: "2026-11-05" },
    ctx("2026-11-03 至 2026-11-05"),
  );
  await app.confirmAgendaAction(a.id, 1);
  const savedId = (await memory.agenda.getAction(a.id)).result!.resourceId;
  assert.ok(
    (await memory.agenda.listEvents("2026-11-04", "2026-11-04")).items.some(
      (e) => e.id === savedId,
    ),
  );
  assert.equal((await memory.agenda.listEvents("2026-11-05", "2026-11-05")).items.length, 0);
  assert.equal((await memory.agenda.searchNotes("%_")).items.length, 0);
});
test("real Runtime produces a durable pending action with no business write", async () => {
  const events: ChatEvent[] = [];
  await app.chat(sessionId, { input: "我想下周日去北海公园游玩", requestId: randomUUID() }, (e) =>
    events.push(e),
  );
  const card = events.find(
    (e): e is Extract<ChatEvent, { kind: "action" }> =>
      e.type === "artifact" && e.kind === "action",
  );
  assert.ok(card);
  const draft = await app.agendaAction(card.actionId);
  assert.equal(draft.status, "pending");
  assert.equal(draft.preview.dateExpression, "2026-11-01");
  assert.equal("time" in draft.preview, false);
  assert.ok(events.some((e) => e.type === "done" && e.status === "completed"));
  const snapshot = await memory.contextStore.loadCurrent(memory.principal, sessionId);
  assert.ok(
    snapshot?.messages.some(
      (m) => m.role === "tool" && m.content?.includes("pending_confirmation"),
    ),
  );
});
test("cards retain their originating reply across turns and completed or interrupted actions", async () => {
  const s = await memory.sessions.create(memory.principal, "card origins");
  const requests = [randomUUID(), randomUUID()];
  for (const requestId of requests)
    await app.chat(s.id, { input: "我想下周日去北海公园游玩", requestId }, () => {});
  const messages = await app.messages(s.id);
  const cards = (await app.agendaActions(s.id)).items;
  assert.equal(cards.length, 2);
  for (const requestId of requests) {
    const turn = await memory.conversations.getTurn(memory.principal, s.id, requestId);
    const card = cards.find((a) => a.requestId === requestId)!;
    assert.ok(card);
    assert.equal(card.turnId, turn!.id);
    const reply = messages.items.find(
      (m) => "turnId" in m && m.turnId === turn!.id && m.role === "assistant",
    );
    assert.equal(card.messageId, reply!.id);
  }
  await app.confirmAgendaAction(cards[0]!.id, cards[0]!.version);
  const saved = (await app.agendaActions(s.id)).items.find((a) => a.id === cards[0]!.id)!;
  assert.equal(saved.messageId, cards[0]!.messageId);
  assert.equal(saved.status, "completed");
  const interruptedRequest = randomUUID();
  const turn = await memory.conversations.startTurn(memory.principal, s.id, {
    requestId: interruptedRequest,
    input: "备忘录",
  });
  const interrupted = await memory.agenda.createDraft(
    "createNote",
    { title: "中断时的操作", content: "待核对" },
    {
      ...ctx("待核对"),
      sessionId: s.id,
      requestId: interruptedRequest,
    },
  );
  await memory.conversations.finishTurn(memory.principal, s.id, {
    requestId: interruptedRequest,
    status: "cancelled",
  });
  const ui = await app.proposeAgendaAction(
    s.id,
    "createNote",
    { title: "界面操作", content: "待核对" },
    randomUUID(),
  );
  const all = (await app.agendaActions(s.id)).items;
  assert.equal(all.find((a) => a.id === interrupted.id)!.turnId, turn.turn.id);
  assert.equal(all.find((a) => a.id === interrupted.id)!.messageId, null);
  assert.equal(all.find((a) => a.id === ui.id)!.turnId, null);
  assert.equal(all.find((a) => a.id === ui.id)!.messageId, null);
  assert.equal(
    (await app.agendaActions(sessionId)).items.some((a) => a.id === ui.id),
    false,
  );
});
test("chat deletion keeps independent plans and M5 export covers agenda", async () => {
  const separate = await memory.sessions.create(memory.principal, "disposable");
  const a = await memory.agenda.createDraft(
    "createNote",
    { title: "独立记录", content: "preserved" },
    { ...ctx("preserved"), sessionId: separate.id },
  );
  const saved = await app.confirmAgendaAction(a.id, 1);
  await memory.sessions.delete(memory.principal, separate.id);
  assert.equal((await memory.agenda.getAction(a.id)).sessionId, null);
  assert.equal(
    (await memory.agenda.getResource("note", saved.result!.resourceId)).data.title,
    "独立记录",
  );
  const exportData = await memory.exporter.exportMyData(memory.principal);
  assert.ok(exportData.agenda?.notes.length);
  assert.ok(exportData.agenda?.actions.length);
  assert.ok(exportData.agenda?.events.length);
});
test("deleting a chat cancels its pending confirmations", async () => {
  const s = await memory.sessions.create(memory.principal, "pending-delete");
  const a = await memory.agenda.createDraft(
    "createNote",
    { title: "待确认记录", content: "must not survive deletion" },
    { ...ctx("pending-delete"), sessionId: s.id },
  );
  await memory.sessions.delete(memory.principal, s.id);
  assert.equal((await memory.agenda.getAction(a.id)).status, "cancelled");
  await assert.rejects(app.confirmAgendaAction(a.id, 1), /ACTION_NOT_PENDING/);
});
test("retention cleans expired draft bodies but preserves completed receipts", async () => {
  const a = await memory.agenda.createDraft(
    "createNote",
    { title: "short-lived", content: "draft-body" },
    ctx("draft-body"),
  );
  time = new Date(time.getTime() + 3 * 86400_000);
  assert.ok(await memory.agenda.pruneExpiredDrafts(1, 100));
  assert.deepEqual((await memory.agenda.getAction(a.id)).preview, {});
  time = new Date("2026-10-23T08:00:00.000Z");
  const exported = await memory.exporter.exportMyData(memory.principal);
  assert.ok(exported.agenda!.actions.some((a) => a.status === "completed" && a.result));
});
test("M5 account purge cascades agenda objects and action receipts", async () => {
  const service = new AgendaService(memory.db, other, clock);
  const s = await memory.sessions.create({ userId: other }, "purge");
  const a = await service.createDraft(
    "createNote",
    { title: "purge", content: "purge" },
    { ...ctx("purge"), sessionId: s.id },
  );
  const purged = await memory.maintenance.purgeMyAccount({ userId: other });
  assert.equal(purged.deletedActions, 1);
  assert.equal(
    (await memory.db.query("SELECT 1 FROM action_requests WHERE id=$1", [a.id])).rows.length,
    0,
  );
});

test("a waiting Workflow can be bypassed for a new note and explicitly resumed", async () => {
  const second = await preparePersistentMemory(options, owner);
  const secondSession = (await second.sessions.create(second.principal, "task switching")).id;
  const secondApp = new ChatApplication({
    clock,
    memory: async () => ({ ...second, agenda: new AgendaService(second.db, owner, clock) }),
    factory: prepareRuntimeFactory({
      offline: true,
      provider: {
        async generate(messages) {
          const last = messages.at(-1);
          if (last?.role === "user" && last.content.includes('"node":"extract-recipe-input"'))
            return { type: "final", content: '{"ingredients":[],"preferences":[]}' };
          if (last?.role === "tool") return { type: "final", content: "请继续核对。" };
          const input = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
          return {
            type: "tool_calls",
            calls: [
              {
                id: randomUUID(),
                ...(input.includes("备忘录")
                  ? { name: "createNote", argumentsJson: '{"title":"临时记录","content":"先带水"}' }
                  : {
                      name: "startWorkflow",
                      argumentsJson: '{"workflowId":"recipe-recommendation"}',
                    }),
              },
            ],
          };
        },
      },
    }),
  });
  try {
    await secondApp.chat(secondSession, { input: "帮我推荐菜", requestId: randomUUID() }, () => {});
    assert.equal((await secondApp.agendaActions(secondSession)).waitingWorkflow, true);
    await secondApp.chat(
      secondSession,
      { input: "先帮我添加备忘录，先带水", requestId: randomUUID(), workflowMode: "pause" },
      () => {},
    );
    const actions = await secondApp.agendaActions(secondSession);
    assert.equal(actions.items[0]?.toolName, "createNote");
    assert.equal(actions.waitingWorkflow, true);
    await secondApp.chat(
      secondSession,
      { input: "继续", requestId: randomUUID(), workflowMode: "resume" },
      () => {},
    );
    assert.equal((await secondApp.agendaActions(secondSession)).waitingWorkflow, true);
  } finally {
    await secondApp.close();
  }
});
