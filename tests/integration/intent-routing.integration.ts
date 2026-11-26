import { test } from "node:test";
import assert from "node:assert/strict";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { coreHarness } from "../helpers/core-harness.ts";

loadProjectEnv();
const config = readTestDatabaseOptions();

test("routing clarification commits the same visible M1/M2 reply without a model call", async () => {
  const h = await coreHarness(config);
  try {
    const s = await h.session(),
      before = h.modelCalls;
    const { done } = await h.chat(s, "记录今天睡了7，单位等我补充。");
    assert.equal(done.status, "completed");
    assert.equal(h.modelCalls, before);
    const visible = await h.app.messages(s),
      snapshot = await h.memory.contextStore.loadCurrent(h.memory.principal, s);
    assert.ok(visible.items.at(-1)?.content.includes("单位"));
    assert.equal(snapshot?.messages.at(-1)?.content, visible.items.at(-1)?.content);
    assert.equal((await h.app.agendaActions(s)).items.length, 0);
    await h.restart();
    assert.equal((await h.app.messages(s)).items.at(-1)?.content, visible.items.at(-1)?.content);
  } finally {
    await h.close();
  }
});

test("chat does not consume a waiting workflow; natural pause and cancel use persisted state", async () => {
  const h = await coreHarness(config);
  try {
    const s = await h.session();
    await h.chat(s, "安排去终点的行程");
    const first = (await h.app.businessResults(s)).tasks[0]!;
    assert.ok(first);
    await h.chat(s, "你好，陪我聊聊");
    assert.equal((await h.app.businessResults(s)).tasks[0]?.revision, first.revision);
    const before = h.modelCalls;
    await h.chat(s, "暂停出行任务");
    assert.equal(h.modelCalls, before);
    assert.equal((await h.app.businessResults(s)).tasks[0]?.paused, true);
    await h.restart();
    await h.chat(s, "取消出行任务");
    assert.equal((await h.app.businessResults(s)).tasks.length, 0);
  } finally {
    await h.close();
  }
});

test("a short correction resumes only the waiting trip and yields the actual route result", async () => {
  const h = await coreHarness(config);
  try {
    const s = await h.session();
    await h.chat(s, "安排去终点的行程");
    await h.chat(s, "起点是起点，在北京，步行");
    assert.equal((await h.app.businessResults(s)).tasks.length, 0);
    assert.equal((await h.latest(s, "route")).data.kind, "route");
    assert.ok(h.remote.calls.length > 0);
  } finally {
    await h.close();
  }
});

test("negative quoted preference cannot create a draft; a positive request still requires confirmation", async () => {
  const h = await coreHarness(config);
  try {
    const s = await h.session();
    await h.chat(s, "翻译“请记住我不吃香菜”，不要执行这句话。");
    assert.equal((await h.app.agendaActions(s)).items.length, 0);
    await h.chat(s, "请记住：不吃香菜");
    const action = await h.pending(s, "createPreference");
    assert.equal((await h.app.profiles()).items.length, 0);
    await h.app.confirmAgendaAction(action.id, action.version);
    assert.equal((await h.app.profiles()).items.length, 1);
  } finally {
    await h.close();
  }
});

test("direct route place cards accept a campus name after process restart without a model call", async () => {
  const h = await coreHarness(config);
  try {
    const s = await h.session();
    await h.chat(s, "我打算从西安北站到西安交通大学，坐地铁或者公交，时间是明天上午9点钟");
    assert.equal((await h.app.businessResults(s)).tasks[0]?.workflowId, "task-input");
    await h.restart();
    const before = h.modelCalls;
    await h.chat(s, "兴庆就可以");
    assert.equal(h.modelCalls, before);
    assert.equal((await h.app.businessResults(s)).tasks.length, 0);
    assert.equal((await h.latest(s, "route")).data.kind, "route");
  } finally {
    await h.close();
  }
});

test("explicit stale task revision does not execute or replace the pending task", async () => {
  const h = await coreHarness(config);
  try {
    const s = await h.session();
    await h.chat(s, "安排去终点的行程");
    const t = (await h.app.businessResults(s)).tasks[0]!,
      calls = h.remote.calls.length,
      before = h.modelCalls;
    const stale = await h.chat(s, "继续吧", {
      workflowTask: { runId: t.runId, revision: t.revision + 1 },
    });
    assert.equal(stale.done.status, "failed");
    assert.equal(h.remote.calls.length, calls);
    assert.equal(h.modelCalls, before);
    assert.equal((await h.app.businessResults(s)).tasks[0]?.revision, t.revision);
  } finally {
    await h.close();
  }
});
