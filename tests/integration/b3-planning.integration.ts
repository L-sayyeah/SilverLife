import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Type from "typebox";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../../src/app/chat-application.ts";
import { PgWorkflowCheckpointStore } from "../../src/memory/pg-checkpoint.ts";
import { BusinessResultStore } from "../../src/domains/results.ts";
import { WorkflowRunner } from "../../src/workflow/runner.ts";
import { planningFixture } from "../helpers/planning-fixture.ts";
import { planningProvider } from "../helpers/planning-provider.ts";
import type { WorkflowDefinition } from "../../src/workflow/types.ts";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import type { LLMProvider } from "../../src/llm/provider.ts";
import { howtocookRecipe } from "../helpers/howtocook-fixture.ts";
import { addDays, localDate } from "../../src/domains/agenda/time.ts";

loadProjectEnv();
const config = readTestDatabaseOptions(),
  owner = `b3_${randomUUID()}`,
  other = `b3_other_${randomUUID()}`;
let memory: Awaited<ReturnType<typeof preparePersistentMemory>>,
  app: ChatApplication,
  session: string;
const fixture = planningFixture();
async function setup(provider: LLMProvider = planningProvider) {
  memory = await preparePersistentMemory(config, owner);
  app = new ChatApplication({
    memory: async () => memory,
    factory: prepareRuntimeFactory({
      provider,
      offline: true,
      mcpSetup: fixture.setup,
      demoReminders: false,
    }),
  });
}
before(async () => {
  await setup();
  await memory.sessions.registerUser(other);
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
const chat = async (input: string, extra: Partial<Parameters<ChatApplication["chat"]>[1]> = {}) => {
  const events: ChatEvent[] = [];
  await app.chat(session, { input, requestId: randomUUID(), ...extra }, (e) => events.push(e));
  return events;
};
test("B3: the reported soft/light day plan persists one three-meal card and replay does not query again", async () => {
  const dayOwner = `b3_daily_${randomUUID()}`,
    input = "给我制定一天的菜谱，我牙口不好，想吃清淡的",
    requestId = randomUUID(),
    remote = planningFixture({
      recipeForQuery: (q) => ({ ...howtocookRecipe, name: q + "的做法", id: `synthetic-${q}` }),
    });
  let dayMemory = await preparePersistentMemory(config, dayOwner);
  const make = () =>
    new ChatApplication({
      memory: async () => dayMemory,
      factory: prepareRuntimeFactory({
        offline: true,
        demoReminders: false,
        mcpSetup: remote.setup,
        provider: {
          async generate(messages) {
            return messages.at(-1)?.role === "tool"
              ? { type: "final", content: "已按默认1人整理三餐，软烂和清淡要求保留在菜单卡中。" }
              : {
                  type: "tool_calls",
                  calls: [
                    {
                      id: randomUUID(),
                      name: "planMeals",
                      argumentsJson: JSON.stringify({ period: "day" }),
                    },
                  ],
                };
          },
        },
      }),
    });
  let dailyApp = make();
  try {
    const id = (await dailyApp.createSession({ persistent: true, consent: true })).id;
    const events: ChatEvent[] = [];
    await dailyApp.chat(id, { input, requestId }, (e) => events.push(e));
    assert.equal(events.find((e) => e.type === "done")?.status, "completed");
    const items = (await dailyApp.businessResults(id)).items;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.kind, "menu");
    const detail = await dailyApp.businessResult(id, items[0]!.id);
    if (detail.data.kind !== "menu") throw new Error("DAILY_MENU_MISSING");
    assert.equal(detail.data.days.length, 1);
    assert.equal(
      detail.data.days[0]!.meals.every((m) => m.recipes.length > 0),
      true,
    );
    assert.deepEqual(detail.data.constraints.preferences, ["软烂易咀嚼", "清淡"]);
    assert.equal((await dayMemory.profiles.list(dayMemory.principal)).items.length, 0);
    const before = remote.calls.length;
    await dailyApp.close();
    dayMemory = await preparePersistentMemory(config, dayOwner);
    dailyApp = make();
    await dailyApp.chat(id, { input, requestId }, () => {});
    assert.equal(remote.calls.length, before);
    assert.equal((await dailyApp.businessResults(id)).items.length, 1);
    const restored = await dailyApp.businessResult(id, items[0]!.id);
    assert.deepEqual(restored.data, detail.data);
  } finally {
    await dailyApp.close();
    const db = new PgMemoryDatabase(config);
    try {
      await db.query("DELETE FROM users WHERE id=$1", [dayOwner]);
    } finally {
      await db.close();
    }
  }
});
test("B3: real Runtime publishes sourced recipe details; note/calendar writes wait for B1 confirmation and bind to the original message", async () => {
  const events = await chat("查看真实菜谱"),
    e = events.find(
      (e): e is Extract<ChatEvent, { kind: "business" }> =>
        e.type === "artifact" && e.kind === "business",
    );
  assert.ok(e);
  const r = await app.businessResult(session, e.resultId);
  assert.equal(r.data.kind, "recipes");
  if (r.data.kind !== "recipes") throw new Error();
  assert.ok(r.data.recipes[0]!.steps.length);
  assert.ok(r.messageId);
  const attempt = randomUUID();
  const a = await app.saveBusinessResult(session, r.id, {
    target: "note",
    requestId: attempt,
  });
  assert.equal(
    (await app.saveBusinessResult(session, r.id, { target: "note", requestId: attempt })).id,
    a.id,
  );
  assert.equal(a.requestId, r.requestId);
  assert.equal((await app.notes()).items.length, 0);
  await app.confirmAgendaAction(a.id, a.version);
  assert.equal((await app.notes()).items.length, 1);
  const expired = await app.saveBusinessResult(session, r.id, {
    target: "calendar",
    requestId: randomUUID(),
    dateExpression: "明天",
  });
  await memory.db.query("UPDATE action_requests SET status='expired' WHERE user_id=$1 AND id=$2", [
    owner,
    expired.id,
  ]);
  const fresh = await app.saveBusinessResult(session, r.id, {
    target: "calendar",
    requestId: randomUUID(),
    dateExpression: "明天",
  });
  assert.notEqual(fresh.id, expired.id);
  assert.equal(fresh.requestId, r.requestId);
  await app.confirmAgendaAction(a.id, a.version);
  assert.equal((await app.notes()).items.length, 1);
  const metrics = events.find(
    (e): e is Extract<ChatEvent, { type: "done" }> => e.type === "done",
  )!.metrics!;
  assert.equal(metrics.modelCalls, 2);
  assert.equal(metrics.toolCalls, 1);
  assert.equal(metrics.mcpAttempts, 1);
});
test("B3: meal workflow applies live confirmed preferences and preserves real shopping list and missing fields", async () => {
  const p = await memory.profiles.put(memory.principal, {
    category: "food",
    key: "allergy",
    text: "过敏：花生",
    source: { kind: "user_direct" },
    expectedVersion: 0,
  });
  const events = await chat("请给2个人规划一周菜单"),
    e = events.find(
      (e): e is Extract<ChatEvent, { kind: "business" }> =>
        e.type === "artifact" && e.kind === "business",
    );
  assert.ok(e);
  const r = await app.businessResult(session, e.resultId);
  assert.equal(r.data.kind, "menu");
  if (r.data.kind !== "menu") throw new Error();
  assert.equal(r.data.days.length, 7);
  assert.ok(r.data.shoppingList.length);
  assert.ok(r.taskId);
  assert.ok(r.data.constraints.sources.includes(`profile:${p.id}:v${p.version}`));
  assert.ok(fixture.calls.at(-1)!.args.allergies instanceof Array);
  assert.deepEqual(fixture.calls.at(-1)!.args.allergies, ["花生"]);
  await memory.profiles.forget(memory.principal, p, p.version);
  await chat("请给2个人规划一周菜单");
  assert.deepEqual(fixture.calls.at(-1)!.args.allergies, []);
});
test("B3: waiting trip can pause, accept a memo, survive process recreation and explicitly resume without repeating committed steps", async () => {
  await chat("帮我安排去终点的行程");
  let tasks = (await app.businessResults(session)).tasks;
  assert.equal(tasks.length, 1);
  const t = tasks[0]!;
  assert.equal(t.workflowId, "trip-planning");
  await app.taskControl(session, t.runId, t.revision, "pause");
  const before = fixture.calls.length;
  const memo = await chat("先加备忘录：出门带水杯");
  assert.ok(memo.some((e) => e.type === "artifact" && e.kind === "action"));
  assert.equal(fixture.calls.length, before);
  assert.equal((await app.businessResults(session)).tasks[0]!.revision, t.revision);
  await app.close();
  await setup();
  tasks = (await app.businessResults(session)).tasks;
  assert.equal(tasks[0]!.paused, true);
  const result = await chat("起点是起点，在北京，步行", {
    workflowTask: { runId: t.runId, revision: t.revision },
  });
  assert.ok(result.some((e) => e.type === "artifact" && e.kind === "business"));
  assert.equal((await app.businessResults(session)).tasks.length, 0);
  assert.equal(
    fixture.calls.slice(before).filter((c) => c.name.startsWith("maps_direction")).length,
    1,
  );
  const steps = await new PgWorkflowCheckpointStore(memory.db, owner, session).load(t.runId);
  assert.equal(steps!.status, "completed");
  const stale = await chat("再次继续", { workflowTask: { runId: t.runId, revision: t.revision } });
  assert.ok(stale.some((e) => e.type === "done" && e.status === "failed"));
  assert.equal(
    fixture.calls.slice(before).filter((c) => c.name.startsWith("maps_direction")).length,
    1,
  );
});
test("B3: invalid extraction remains a durable waiting task and can resume after restart without retrying the model", async () => {
  const previous = session;
  const input = "请启动出行规划流程，安排去北京故宫的行程，起点和交通方式我稍后补充。";
  let extractionCalls = 0;
  await app.close();
  await setup({
    async generate(messages, tools, options) {
      if (!tools.length) {
        extractionCalls++;
        return {
          type: "final",
          content: JSON.stringify({
            origin: "",
            destination: "北京故宫",
            city: "北京",
            mode: "",
            confirmed: { origin: "" },
          }),
        };
      }
      return planningProvider.generate(messages, tools, options);
    },
  });
  session = (await app.createSession({ persistent: true, consent: true })).id;
  try {
    const before = fixture.calls.length,
      events = await chat(input);
    assert.ok(
      events.some(
        (e) =>
          e.type === "done" && e.status === "completed" && !e.text.includes("schema validation"),
      ),
    );
    const task = (await app.businessResults(session)).tasks[0]!;
    assert.ok(task);
    assert.equal(task.status, "waiting_for_input");
    assert.equal(extractionCalls, 1);
    assert.equal(fixture.calls.length, before);
    const stored = await new PgWorkflowCheckpointStore(memory.db, owner, session).load(task.runId);
    assert.equal(stored!.usage.modelCalls, 1);
    assert.equal(stored!.usage.toolCalls, 0);
    assert.equal(stored!.startContext.currentUserInput, input);
    await app.close();
    await setup({
      async generate(messages, tools, options) {
        if (!tools.length)
          return {
            type: "final",
            content: JSON.stringify({
              origin: "北京站",
              destination: "北京故宫",
              city: "北京",
              mode: "walking",
            }),
          };
        return planningProvider.generate(messages, tools, options);
      },
    });
    const restored = (await app.businessResults(session)).tasks[0]!;
    assert.equal(restored.runId, task.runId);
    assert.equal(restored.revision, task.revision);
    const completed = await chat("从北京站出发，步行，城市是北京", {
      workflowTask: { runId: restored.runId, revision: restored.revision },
    });
    assert.ok(completed.some((e) => e.type === "artifact" && e.kind === "business"));
    assert.equal((await app.businessResults(session)).tasks.length, 0);
    assert.equal(
      fixture.calls.slice(before).filter((c) => c.name.startsWith("maps_direction")).length,
      1,
    );
  } finally {
    session = previous;
    await app.close();
    await setup();
  }
});

test("B3: a new Xi'an trip replaces Beijing, selects a campus by name after restart without model or search repetition", async () => {
  const previous = session;
  let modelCalls = 0;
  const provider: LLMProvider = {
    generate: (...args) => {
      modelCalls++;
      return planningProvider.generate(...args);
    },
  };
  await app.close();
  await setup(provider);
  session = (await app.createSession({ persistent: true, consent: true })).id;
  try {
    const first = await chat(
      "请启动出行规划流程，安排去北京故宫的行程，起点和交通方式我稍后补充。",
    );
    assert.ok(
      first.some((e) => e.type === "done" && /目的地.*北京故宫/u.test(e.text)),
      JSON.stringify(first.filter((e) => e.type === "done")),
    );
    assert.ok(
      first.some(
        (e) => e.type === "done" && e.text.includes("从哪里出发") && !e.text.includes("要去哪里"),
      ),
    );
    const modelsBefore = modelCalls;
    await chat("我打算从西安北站到西安交通大学，坐地铁或者公交，时间是明天上午9点钟");
    assert.equal(modelCalls, modelsBefore);
    const { tasks, items } = await app.businessResults(session),
      task = tasks[0]!;
    assert.ok(task.choiceResultId);
    assert.doesNotMatch(task.prompt, /复制|坐标/);
    const result = await app.businessResult(session, task.choiceResultId);
    assert.equal(result.data.kind, "place_choices");
    if (result.data.kind !== "place_choices") throw new Error();
    assert.equal(result.data.request.origin, "西安北站");
    assert.equal(result.data.request.destination, "西安交通大学");
    assert.equal(result.data.request.mode, "transit");
    assert.equal(result.data.request.city, undefined);
    assert.equal(result.data.departure!.time, "09:00");
    const date = result.data.departure!.date;
    assert.ok(date);
    assert.doesNotMatch(JSON.stringify(items), /coordinates|sourceId/);
    const rpcBefore = fixture.calls.length;
    await app.close();
    await setup(provider);
    const restored = (await app.businessResults(session)).tasks[0]!;
    assert.equal(restored.choiceResultId, task.choiceResultId);
    assert.equal(restored.revision, task.revision);
    const completed = await chat("兴庆校区");
    assert.equal(modelCalls, modelsBefore);
    assert.ok(completed.some((e) => e.type === "done" && e.text.includes("09:00")));
    const calls = fixture.calls.slice(rpcBefore);
    assert.equal(calls.filter((c) => c.name === "maps_text_search").length, 0);
    assert.equal(calls.filter((c) => c.name === "maps_search_detail").length, 2);
    assert.equal(calls.filter((c) => c.name === "maps_direction_transit_integrated").length, 1);
    const routeSummary = (await app.businessResults(session)).items.find(
      (x) => x.kind === "route",
    )!;
    const route = await app.businessResult(session, routeSummary.id);
    if (route.data.kind !== "route") throw new Error();
    assert.equal(route.data.departure!.date, date);
    assert.equal(route.data.departure!.time, "09:00");
    assert.match(route.data.destination.name, /兴庆校区/);
    assert.equal(route.data.alternatives[0]!.transfers, 0);
    assert.equal((await app.businessResults(session)).tasks.length, 0);
  } finally {
    session = previous;
    await app.close();
    await setup();
  }
});

test("direct Agent place choices create a waiting task and a campus reply executes transit after restart", async () => {
  const previous = session;
  let modelCalls = 0;
  const provider: LLMProvider = {
    generate: (...args) => {
      modelCalls++;
      return planningProvider.generate(...args);
    },
  };
  await app.close();
  await setup(provider);
  session = (await app.createSession({ persistent: true, consent: true })).id;
  try {
    await chat("我打算从西安北站到西安交通大学，坐地铁或者公交，时间是明天上午9点钟");
    const task = (await app.businessResults(session)).tasks[0]!;
    assert.equal(task.workflowId, "task-input");
    assert.ok(task.choiceResultId);
    const models = modelCalls,
      before = fixture.calls.length;
    await app.close();
    await setup(provider);
    const completed = await chat("兴庆校区");
    assert.ok(completed.some((e) => e.type === "done" && e.text.includes("路线已查好")));
    assert.equal(modelCalls, models);
    assert.equal(
      fixture.calls.slice(before).filter((c) => c.name === "maps_text_search").length,
      0,
    );
    assert.equal(
      fixture.calls.slice(before).filter((c) => c.name === "maps_direction_transit_integrated")
        .length,
      1,
    );
    assert.equal((await app.businessResults(session)).tasks.length, 0);
  } finally {
    session = previous;
    await app.close();
    await setup();
  }
});

test("legacy orphan place choices are adopted and executed instead of being treated as ordinary chat", async () => {
  const previous = session;
  session = (await app.createSession({ persistent: true, consent: true })).id;
  try {
    await chat("我打算从西安北站到西安交通大学，坐地铁或者公交，时间是明天上午9点钟");
    const task = (await app.businessResults(session)).tasks[0]!;
    await memory.db.query("DELETE FROM workflow_checkpoints WHERE user_id=$1 AND run_id=$2", [
      owner,
      task.runId,
    ]);
    const before = fixture.calls.length;
    await app.close();
    await setup();
    const completed = await chat("兴庆校区");
    assert.ok(completed.some((e) => e.type === "done" && e.text.includes("路线已查好")));
    assert.equal(
      fixture.calls.slice(before).filter((c) => c.name === "maps_direction_transit_integrated")
        .length,
      1,
    );
    assert.equal(
      fixture.calls.slice(before).filter((c) => c.name === "maps_text_search").length,
      0,
    );
  } finally {
    session = previous;
  }
});

test("a model-defined compact form survives restart, validates choices, executes once and keeps unrelated notes separate", async () => {
  const previous = session;
  session = (await app.createSession({ persistent: true, consent: true })).id;
  try {
    await chat("帮我规划复杂出行，几个条件都没确定");
    let task = (await app.businessResults(session)).tasks[0]!;
    assert.ok("formResultId" in task && task.formResultId);
    const resultId = task.formResultId as string;
    const form = await app.businessResult(session, resultId);
    assert.equal(form.kind, "task_form");
    const before = fixture.calls.length;
    await chat("先加备忘录：出门带水杯");
    assert.equal((await app.businessResults(session)).tasks[0]!.revision, task.revision);
    assert.equal(fixture.calls.length, before);
    await app.close();
    await setup();
    const bad = await chat("提交出行表格", {
      workflowTask: { runId: task.runId, revision: task.revision },
      formSubmission: {
        resultId,
        values: { origin: "起点", destination: "终点", mode: "flying", dateExpression: "明天" },
      },
    });
    assert.ok(bad.some((e) => e.type === "done" && e.text.includes("核对表格")));
    assert.equal(fixture.calls.length, before);
    task = (await app.businessResults(session)).tasks[0]!;
    const values = {
      origin: "起点",
      destination: "终点",
      mode: "walking",
      dateExpression: "明天",
      time: "09:00",
    };
    const args = {
      workflowTask: { runId: task.runId, revision: task.revision },
      formSubmission: { resultId, values },
    };
    const completed = await chat("已填写出行表格", args);
    assert.ok(completed.some((e) => e.type === "done" && e.text.includes("路线已查好")));
    assert.equal((await app.businessResults(session)).tasks.length, 0);
    const after = fixture.calls.length;
    await chat("再次提交出行表格", args);
    assert.equal(fixture.calls.length, after);
    await assert.rejects(
      () => chat("再次提交", { formSubmission: { resultId, values } }),
      /INPUT_SELECTION_STALE/,
    );
  } finally {
    session = previous;
  }
});

test("calendar form submission produces a B1 confirmation, not a committed plan or reminder", async () => {
  const previous = session;
  session = (await app.createSession({ persistent: true, consent: true })).id;
  try {
    await chat("帮我安排复杂计划，日期时间地点都还没确定");
    const task = (await app.businessResults(session)).tasks[0]!;
    assert.ok("formResultId" in task && task.formResultId);
    const date = addDays(localDate(new Date().toISOString(), app.currentTimeZone), 1);
    const before = (await app.calendar(date, date)).items.length;
    const events = await chat(`去公园散步；${date}；09:00；合成公园；提前30分钟`, {
      workflowTask: { runId: task.runId, revision: task.revision },
      formSubmission: {
        resultId: task.formResultId as string,
        values: {
          title: "去公园散步",
          dateExpression: date,
          time: "09:00",
          location: "合成公园",
          reminderMinutesBefore: "30",
        },
      },
    });
    const action = events.find(
      (e): e is Extract<ChatEvent, { kind: "action" }> =>
        e.type === "artifact" && e.kind === "action",
    );
    assert.ok(action);
    assert.equal((await app.calendar(date, date)).items.length, before);
    const draft = await app.agendaAction(action.actionId);
    assert.equal(draft.status, "pending");
    await app.confirmAgendaAction(draft.id, draft.version);
    assert.equal((await app.calendar(date, date)).items.length, before + 1);
  } finally {
    session = previous;
  }
});

test("B3: route save is explicit, stores selected guidance, and an earlier query becomes stale", async () => {
  await chat("查询路线");
  const first = (await app.businessResults(session)).items
    .filter((x) => x.kind === "route")
    .at(-1)!;
  const a = await app.saveBusinessResult(session, first.id, {
    target: "calendar",
    dateExpression: "明天",
    requestId: randomUUID(),
  });
  assert.equal(a.status, "pending");
  assert.equal("time" in a.preview, false);
  assert.match(String(a.args.description), /Amap/);
  await app.confirmAgendaAction(a.id, a.version);
  await chat("改变起点，重新查询路线");
  await assert.rejects(
    () => app.saveBusinessResult(session, first.id, { target: "note", requestId: randomUUID() }),
    /BUSINESS_RESULT_STALE/,
  );
});
test("B3: multiple waiting tasks require selection and cancellation never consumes the other task", async () => {
  const current = session;
  session = (await app.createSession({ persistent: true, consent: true })).id;
  try {
    await chat("帮我规划菜单");
    await chat("帮我安排去终点的行程");
    const tasks = (await app.businessResults(session)).tasks;
    assert.equal(tasks.length, 2);
    const before = fixture.calls.length,
      ambiguous = await chat("继续", { workflowMode: "resume" });
    assert.ok(ambiguous.some((e) => e.type === "done" && e.text.includes("任务卡选择")));
    assert.equal(fixture.calls.length, before);
    const menu = tasks.find((t) => t.workflowId === "meal-planning")!,
      trip = tasks.find((t) => t.workflowId === "trip-planning")!;
    await app.taskControl(session, menu.runId, menu.revision, "cancel");
    const remaining = (await app.businessResults(session)).tasks;
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.revision, trip.revision);
    await chat("起点是起点，在北京，步行", {
      workflowTask: { runId: trip.runId, revision: trip.revision },
    });
    assert.equal((await app.businessResults(session)).tasks.length, 0);
  } finally {
    session = current;
  }
});
test("B3: PostgreSQL CAS allows only one resumed step, checks ownership and confirms a committed response after a simulated lost acknowledgement", async () => {
  const sid = (await memory.sessions.create(memory.principal, "CAS synthetic")).id,
    store = new PgWorkflowCheckpointStore(memory.db, owner, sid);
  let executions = 0;
  const definition: WorkflowDefinition<{ n: number }, string> = {
    id: "b3-cas",
    initialStep: "ask",
    stateSchema: Type.Object({ n: Type.Integer() }, { additionalProperties: false }),
    outputSchema: Type.String(),
    createInitialState: () => ({ n: 0 }),
    steps: [
      {
        id: "ask",
        run: ({ state, input }) => {
          if (input === "start")
            return { kind: "wait", state: { ...state }, resumeAt: "ask", prompt: "continue" };
          executions++;
          return { kind: "complete", state: { n: 1 }, output: "done" };
        },
      },
    ],
  };
  const r = new WorkflowRunner(definition, { checkpointStore: store }),
    s = await r.run("start", { sessionId: sid });
  const otherStore = new PgWorkflowCheckpointStore(memory.db, other, sid);
  assert.equal(await otherStore.load(s.runId), undefined);
  assert.equal((await otherStore.listWaiting(sid)).length, 0);
  assert.equal(
    await otherStore.compareAndSwap(s.runId, s.revision, { ...s, revision: s.revision + 1 }),
    false,
  );
  const out = await Promise.allSettled([
    r.resumeById(s.runId, s.revision, "go", { sessionId: sid }),
    new WorkflowRunner(definition, { checkpointStore: store }).resumeById(
      s.runId,
      s.revision,
      "go",
      { sessionId: sid },
    ),
  ]);
  assert.equal(out.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(executions, 1);
  let lost = true;
  const uncertain = {
    create: store.create.bind(store),
    load: store.load.bind(store),
    listWaiting: store.listWaiting.bind(store),
    listRunning: store.listRunning.bind(store),
    compareAndSwap: async (...args: Parameters<typeof store.compareAndSwap>) => {
      const ok = await store.compareAndSwap(...args);
      if (lost && ok) {
        lost = false;
        throw new Error("synthetic lost acknowledgement");
      }
      return ok;
    },
  };
  const recovered = await new WorkflowRunner(definition, { checkpointStore: uncertain }).run("go", {
    sessionId: sid,
  });
  assert.equal(recovered.status, "completed");
  assert.equal(executions, 2);
});
test("B3: restart never replays an executing step; export, owner/session isolation and account cascade cover new data", async () => {
  const store = new PgWorkflowCheckpointStore(memory.db, owner, session),
    old = (
      await memory.db.query<{ snapshot: unknown }>(
        "SELECT snapshot FROM workflow_checkpoints WHERE user_id=$1 AND session_id=$2 AND snapshot->>'workflowId'='trip-planning' LIMIT 1",
        [owner, session],
      )
    ).rows[0]!.snapshot;
  const s = {
    ...(old as object),
    runId: randomUUID(),
    taskId: randomUUID(),
    revision: 0,
    status: "running",
    executionState: "executing",
    stepId: "query",
  } as Parameters<typeof store.create>[0];
  const { output: _output, ...active } = s;
  void _output;
  await store.create(active);
  const before = fixture.calls.length;
  const events = await chat("继续", { workflowTask: { runId: s.runId, revision: 0 } });
  assert.ok(events.some((e) => e.type === "done" && e.status === "failed"));
  assert.equal(fixture.calls.length, before);
  await assert.rejects(
    () => memory.maintenance.purgeMyAccount(memory.principal),
    /ACCOUNT_HAS_PENDING_WORKFLOW/,
  );
  await assert.rejects(
    () => memory.sessions.delete(memory.principal, session),
    /SESSION_HAS_PENDING_WORKFLOW/,
  );
  const otherStore = new BusinessResultStore(session, { db: memory.db, owner: other });
  assert.deepEqual(await otherStore.list(), []);
  const another = (await memory.sessions.create(memory.principal, "different")).id;
  assert.deepEqual(await new BusinessResultStore(another, { db: memory.db, owner }).list(), []);
  const exported = await app.exportData();
  assert.ok(exported.planning!.results.length);
  assert.ok(exported.planning!.tasks.length);
  assert.doesNotMatch(
    JSON.stringify(exported.planning!.tasks),
    /relevantConversation|startContext/,
  );
  await memory.db.query("DELETE FROM workflow_checkpoints WHERE run_id=$1 AND user_id=$2", [
    s.runId,
    owner,
  ]);
  const receipt = await memory.maintenance.purgeMyAccount(memory.principal);
  assert.ok(receipt.deletedPlanningResults! > 0);
  assert.ok(receipt.deletedWorkflowTasks! > 0);
  assert.equal(
    (await memory.db.query("SELECT 1 FROM business_results WHERE user_id=$1", [owner])).rows.length,
    0,
  );
});
