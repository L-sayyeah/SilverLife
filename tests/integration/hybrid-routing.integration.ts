import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { coreHarness } from "../helpers/core-harness.ts";
import type { SemanticProposal } from "../../src/routing/hybrid.ts";
import type { LLMProvider } from "../../src/llm/provider.ts";
loadProjectEnv();
const config = readTestDatabaseOptions();
const proposal = (patch: Partial<SemanticProposal> = {}): SemanticProposal => ({
  intents: ["food.recipe.query"],
  decision: "agent_tools",
  relation: "new",
  missingFields: [],
  taskRef: null,
  workflowId: null,
  historyMode: null,
  slots: {},
  ...patch,
});

test("hybrid request counts classifier and actual Agent calls, commits M1/M2, and deduplicates retries", async () => {
  let calls = 0;
  const routingProvider: LLMProvider = {
    generate: async () => {
      calls++;
      return { type: "final", content: JSON.stringify(proposal()) };
    },
  };
  const h = await coreHarness(config, { provider: routingProvider });
  try {
    const s = await h.session(),
      requestId = randomUUID(),
      input = "请查菜谱，再查详细做法。";
    const { done } = await h.chat(s, input, { requestId });
    assert.equal(done.status, "completed");
    assert.equal(calls, 1);
    assert.equal(done.metrics?.routerModelCalls, 1);
    assert.equal(done.metrics?.modelCalls, h.modelCalls + 1);
    assert.ok((await h.latest(s, "recipes")).data.kind === "recipes");
    const snapshot = await h.memory.contextStore.loadCurrent(h.memory.principal, s);
    assert.ok(snapshot);
    assert.ok(!JSON.stringify(snapshot).includes("你是SilverLife的意图路由器"));
    const agentCalls = h.modelCalls;
    const retry = await h.chat(s, input, { requestId });
    assert.equal(retry.done.status, "completed");
    assert.equal(calls, 1);
    assert.equal(h.modelCalls, agentCalls);
    assert.equal(retry.done.metrics?.routerModelCalls, 0);
  } finally {
    await h.close();
  }
});

test("semantic preference classification still produces a confirmation draft only", async () => {
  const routingProvider: LLMProvider = {
    generate: async () => ({
      type: "final",
      content: JSON.stringify(
        proposal({ intents: ["memory.preference.create", "conversation.chat"] }),
      ),
    }),
  };
  const h = await coreHarness(config, { provider: routingProvider });
  try {
    const s = await h.session();
    const { done } = await h.chat(s, "请记住我的饮食偏好：不吃香菜，再陪我聊聊。");
    assert.equal(done.metrics?.routerModelCalls, 1);
    const card = await h.pending(s, "createPreference");
    assert.equal((await h.app.profiles()).items.length, 0);
    await h.app.confirmAgendaAction(card.id, card.version);
    assert.equal((await h.app.profiles()).items.length, 1);
  } finally {
    await h.close();
  }
});

test("semantic compound control pauses the real task and continues the recipe query", async () => {
  const routingProvider: LLMProvider = {
    generate: async (messages) => {
      const context = JSON.parse(messages[1]!.content!);
      return {
        type: "final",
        content: JSON.stringify(
          proposal({
            intents: ["control.task.pause", "food.recipe.query"],
            decision: "task_control",
            relation: "pause",
            taskRef: context.tasks[0].ref,
            workflowId: context.tasks[0].workflowId,
          }),
        ),
      };
    },
  };
  const h = await coreHarness(config, { provider: routingProvider });
  try {
    const s = await h.session();
    await h.chat(s, "安排去终点的行程");
    const task = (await h.app.businessResults(s)).tasks[0]!;
    const { done } = await h.chat(s, "先暂停出行任务，再查一道西红柿炒鸡蛋的菜谱。");
    assert.equal(done.status, "completed");
    assert.equal(done.metrics?.routerModelCalls, 1);
    const after = (await h.app.businessResults(s)).tasks[0]!;
    assert.equal(after.runId, task.runId);
    assert.equal(after.paused, true);
    assert.ok((await h.latest(s, "recipes")).data.kind === "recipes");
  } finally {
    await h.close();
  }
});

test("a timed-out semantic provider falls back to the real Agent without blocking its tool result", async () => {
  const h = await coreHarness(config, {
    provider: { generate: async () => new Promise(() => {}) },
    timeoutMs: 100,
  });
  try {
    const s = await h.session(),
      { done } = await h.chat(s, "请查菜谱，再查详细做法。");
    assert.equal(done.status, "completed");
    assert.equal(done.metrics?.routerModelCalls, 1);
    assert.ok((await h.latest(s, "recipes")).data.kind === "recipes");
  } finally {
    await h.close();
  }
});

test("cancelling the classifier prevents Agent and business execution", async () => {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const h = await coreHarness(config, {
    provider: {
      generate: async () => {
        started();
        return new Promise(() => {});
      },
    },
  });
  try {
    const s = await h.session(),
      pending = h.chat(s, "请查菜谱，再查详细做法。");
    await ready;
    h.app.cancel(s);
    const { done } = await pending;
    assert.equal(done.status, "cancelled");
    assert.equal(h.modelCalls, 0);
    assert.equal(h.remote.calls.length, 0);
    assert.equal((await h.app.agendaActions(s)).items.length, 0);
  } finally {
    await h.close();
  }
});
