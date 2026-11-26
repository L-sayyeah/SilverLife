import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../../src/app/chat-application.ts";
import { planningFixture } from "../helpers/planning-fixture.ts";
import type { LLMProvider } from "../../src/llm/provider.ts";
import type { ConversationRoutingContext } from "../../src/routing/types.ts";
import { BusinessResultStore } from "../../src/domains/results.ts";
import {
  returnTripFixture,
  returnTripInput,
  returnTripOrigin,
  returnTripDestination,
} from "../helpers/return-trip-fixture.ts";

loadProjectEnv();
const config = readTestDatabaseOptions();

test("an older committed route and the latest restaurant offer survive chat-window eviction and restart", async () => {
  const owner = `return_trip_${randomUUID()}`,
    fixture = returnTripFixture({ unexpectedNotice: true });
  const open = async () => {
    const memory = await preparePersistentMemory(config, owner);
    return {
      memory,
      app: new ChatApplication({
        memory: async () => memory,
        factory: prepareRuntimeFactory({
          offline: true,
          mcpSetup: fixture.remote.setup,
          provider: fixture.provider,
          semanticRouting: false,
        }),
      }),
    };
  };
  let current = await open();
  const chat = async (session: string, input: string) => {
    const events: ChatEvent[] = [];
    await current.app.chat(session, { input, requestId: randomUUID() }, (e) => events.push(e));
    const done = events.find((e) => e.type === "done");
    assert.equal(done?.status, "completed");
    return done!;
  };
  try {
    const s = (await current.app.createSession({ persistent: true, consent: true })).id;
    await chat(s, returnTripInput);
    await chat(s, "就按刚才的终点，帮我找附近的餐厅。");
    const store = new BusinessResultStore(s, { db: current.memory.db, owner });
    const originalRoute = await store.latestCompleted(["route"]);
    assert.ok(originalRoute?.data.kind === "route");
    await store.put(
      {
        ...originalRoute.data,
        origin: {
          ...originalRoute.data.origin,
          name: "未提交的错误起点",
          coordinates: "116.1,39.1",
        },
      },
      "synthetic-uncommitted-route",
    );
    assert.equal((await store.latestCompleted(["route"]))?.id, originalRoute.id);
    // M1-only writes also invalidate M2, checking both visible-history fallback and old-route proof.
    for (let i = 0; i < 9; i++) {
      const requestId = `synthetic-chat-${i}`;
      await current.memory.conversations.startTurn(current.memory.principal, s, {
        requestId,
        input: `陪我聊第${i}件事`,
      });
      await current.memory.conversations.finishTurn(current.memory.principal, s, {
        requestId,
        status: "completed",
        output: "合成普通聊天回复。",
      });
    }
    const recent = await current.memory.conversations.getCompletedHistory(
      current.memory.principal,
      s,
      16,
    );
    assert.ok(!recent.some((m) => m.content === returnTripInput));
    await current.app.close();
    current = await open();
    await chat(s, "推荐几道菜，要不太甜的，荤素搭配，不用给我菜谱");
    await chat(s, "不吃粤菜了，推荐点其他菜系吧，对了，我已经返回了");
    await chat(s, "你知道我回到哪里吗");
    await chat(s, "我返回之前出发的地方");
    await chat(s, "创新港忘记了吗");
    await current.app.close();
    current = await open();
    await current.memory.conversations.startTurn(current.memory.principal, s, {
      requestId: "legacy-recommendation",
      input: "推荐吧",
    });
    await current.memory.conversations.finishTurn(current.memory.principal, s, {
      requestId: "legacy-recommendation",
      status: "completed",
      output: "请告诉我要改成什么内容。",
    });
    await current.app.close();
    current = await open();
    const last = await chat(s, "现在知道我是什么意思了吧");
    assert.match(last.text, /合成测试餐厅/u);
    assert.doesNotMatch(last.text, /模拟服务通知|两者皆妥/u);
    assert.equal(last.metrics?.historyQueries, 0);
    assert.equal(last.metrics?.routerModelCalls, 0);
    assert.deepEqual(
      fixture.remote.calls
        .filter((c) => c.name === "maps_around_search")
        .map((c) => c.args.location),
      [returnTripDestination, returnTripOrigin],
    );
    assert.equal(fixture.remote.calls.filter((c) => c.name.startsWith("maps_direction")).length, 1);
    assert.equal(fixture.remote.calls.filter((c) => c.name.startsWith("mcp_howtocook")).length, 0);
    const beforeRecall = fixture.remote.calls.length;
    const recalled = await chat(s, "你知道我回到哪里吗");
    assert.match(recalled.text, /创新港地铁站A口/u);
    assert.equal(recalled.metrics?.toolCalls, 0);
    assert.equal(fixture.remote.calls.length, beforeRecall);
    const snapshot = await current.memory.contextStore.loadCurrent(current.memory.principal, s);
    assert.ok(!JSON.stringify(snapshot).includes('"locationFocus"'));
    assert.ok(!JSON.stringify(snapshot).includes('"recentMessages"'));
    const otherSession = (await current.app.createSession({ persistent: true, consent: true })).id;
    const otherStore = new BusinessResultStore(otherSession, { db: current.memory.db, owner });
    assert.equal(await otherStore.latestCompleted(["route"]), undefined);
  } finally {
    try {
      await current.memory.db.query("DELETE FROM users WHERE id=$1", [owner]);
    } finally {
      await current.app.close();
    }
  }
});

test("route destination survives process-state recreation, local recall and a restaurant-search repair", async () => {
  const owner = `continuity_${randomUUID()}`;
  const remote = planningFixture({ includeAround: true });
  let classifierCalls = 0;
  const seen: ConversationRoutingContext[] = [];
  const provider: LLMProvider = {
    async generate(messages, tools) {
      const last = messages.at(-1)!;
      if (last.role === "tool") return { type: "final", content: "合成查询已完成。" };
      if (last.content === "从起点到终点，步行，查路线")
        return {
          type: "tool_calls",
          calls: [
            {
              id: randomUUID(),
              name: "planRoute",
              argumentsJson: JSON.stringify({
                origin: "起点",
                destination: "终点",
                mode: "walking",
              }),
            },
          ],
        };
      const slot = messages.find(
        (m) => m.role === "assistant" && m.content?.startsWith("以下是应用读取的记忆资料"),
      );
      const payload = slot?.content
        ? JSON.parse(slot.content.slice(slot.content.indexOf("\n") + 1))
        : {};
      const conversation: ConversationRoutingContext | undefined = payload.conversation
        ? JSON.parse(payload.conversation)
        : undefined;
      assert.ok(conversation?.route);
      assert.equal(conversation.route.destination.name, "终点");
      seen.push(conversation);
      if (last.content?.includes("我之前") || last.content === "我最开始说要去哪里来着")
        return { type: "final", content: "您本次要去终点。" };
      const tool = tools.find((t) => t.name.includes("maps_around_search"));
      assert.ok(tool);
      return {
        type: "tool_calls",
        calls: [
          {
            id: randomUUID(),
            name: tool.name,
            argumentsJson: JSON.stringify({
              location: conversation.route.destination.coordinates,
              keywords: "餐厅",
            }),
          },
        ],
      };
    },
  };
  async function open() {
    const memory = await preparePersistentMemory(config, owner);
    const app = new ChatApplication({
      memory: async () => memory,
      factory: prepareRuntimeFactory({
        offline: true,
        mcpSetup: remote.setup,
        provider,
        semanticRouting: true,
        routingProvider: {
          async generate() {
            classifierCalls++;
            throw new Error("Unexpected classifier");
          },
        },
      }),
    });
    return { app, memory };
  }
  let current = await open();
  const chat = async (session: string, input: string, recallHistory = false) => {
    const events: ChatEvent[] = [];
    await current.app.chat(session, { input, requestId: randomUUID(), recallHistory }, (e) =>
      events.push(e),
    );
    const done = events.find((e) => e.type === "done");
    assert.equal(done?.type, "done");
    if (!done || done.type !== "done") throw new Error("Missing completion");
    assert.equal(done.status, "completed");
    return done;
  };
  try {
    const s = await current.app.createSession({ persistent: true, consent: true });
    await chat(s.id, "从起点到终点，步行，查路线");
    await current.app.close();
    current = await open();
    const nearby = await chat(s.id, "你能找到对应附近的餐厅吗？有什么推荐的餐厅？");
    assert.equal(nearby.metrics?.historyQueries, 0);
    const recall = await chat(s.id, "我之前是和和你说了，我要去哪吗", true);
    assert.equal(recall.text, "您本次要去终点。");
    assert.equal(recall.metrics?.historyQueries, 0);
    const initialRecall = await chat(s.id, "我最开始说要去哪里来着");
    assert.equal(initialRecall.text, "您本次要去终点。");
    assert.equal(initialRecall.metrics?.historyQueries, 0);
    assert.equal(initialRecall.metrics?.toolCalls, 0);
    assert.equal(classifierCalls, 0);
    // An existing bad conversation already contains this repair and the old fixed question.
    // An M1-only legacy write invalidates M2, exercising the real visible-history fallback too.
    const legacyRepair = "没告诉你是哪家商场、哪家店，是因为我不知道，我想让你帮我查找啊";
    await current.memory.conversations.startTurn(current.memory.principal, s.id, {
      requestId: "legacy-clarification",
      input: legacyRepair,
    });
    await current.memory.conversations.finishTurn(current.memory.principal, s.id, {
      requestId: "legacy-clarification",
      status: "completed",
      output: "您想去哪里？告诉我地点名称就可以。",
    });
    await chat(s.id, "没告诉你是哪家商场、哪家店，是因为我不知道，我想让你帮我查找啊");
    assert.deepEqual(
      remote.calls.filter((c) => c.name === "maps_around_search").map((c) => c.args.location),
      ["116.4,39.4", "116.4,39.4"],
    );
    assert.equal(remote.calls.filter((c) => c.name.startsWith("maps_direction")).length, 1);
    assert.equal(classifierCalls, 0);
    assert.equal(seen.length, 4);
    const snapshot = await current.memory.contextStore.loadCurrent(current.memory.principal, s.id);
    assert.ok(snapshot);
    assert.ok(!JSON.stringify(snapshot).includes('"recentUserInputs"'));
    assert.ok(!JSON.stringify(snapshot).includes("应用读取的记忆资料"));
    assert.equal(
      (await current.memory.conversations.getCompletedHistory(current.memory.principal, s.id))
        .length,
      12,
    );
  } finally {
    try {
      await current.memory.db.query("DELETE FROM users WHERE id=$1", [owner]);
    } finally {
      await current.app.close();
    }
  }
});
