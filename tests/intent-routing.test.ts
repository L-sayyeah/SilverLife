import { describe, it, expect, vi } from "vitest";
import Type from "typebox";
import { routeInput } from "../src/routing/router.ts";
import { placeChoicePhrase } from "../src/routing/language.ts";
import type { RoutingContext, RoutingTask } from "../src/routing/types.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import type { LLMProvider } from "../src/llm/provider.ts";
import {
  loadIntentDataset,
  observeIntentRoute,
  intentFixtureContext,
} from "../src/eval/intent-routing.ts";
import { traceMetadata } from "../src/observability/metadata.ts";

const base: RoutingContext = {
  input: "",
  referenceAt: "2026-10-24T06:00:00.000Z",
  timeZone: "Asia/Shanghai",
  capabilities: ["llm", "database", "amap", "howtocook", "usda"],
};
const route = (input: string, context: Partial<RoutingContext> = {}) =>
  routeInput({ ...base, ...context, input });
const trip: RoutingTask = {
  ref: "trip",
  revision: 3,
  workflowId: "trip-planning",
  status: "waiting_for_input",
  paused: false,
  expectedFields: ["destination"],
  request: { origin: "西安北站", destination: "西安交通大学", mode: "transit" },
  candidates: ["西安交通大学兴庆校区", "西安交通大学曲江校区"],
};

describe("host intent routing", () => {
  it.each([
    ["查一下西红柿炒鸡蛋的食材和做法。", "food.recipe.query", "findRecipes"],
    ["查询最近一周的血压记录。", "health.record.list", "listHealthRecords"],
    ["看看这周日有没有已经保存的计划。", "agenda.event.list", "listCalendarEvents"],
    ["上海人民广场到外滩，选择走路，查距离和耗时。", "travel.route.query", "planRoute"],
    ["保存昨天的血压，128/78毫米汞柱。", "health.record.create", "createHealthRecord"],
  ])("recognizes domain and exposes a candidate: %s", (input, intent, tool) => {
    const r = route(input);
    expect(r.intents).toEqual([intent]);
    expect(r.candidateTools).toContain(tool);
    expect(r.routerModelCalls).toBe(0);
    expect(r.decision).toBe("agent_tools");
  });
  it("distinguishes a future measurement reminder from a measured record", () => {
    const r = route("后天上午9点提醒我称体重");
    expect(r.intents).toEqual(["agenda.event.create"]);
  });
  it("keeps quotes and negative requests from granting write tools", () => {
    const r = route("把“请记住我不吃香菜”改写得客气一点，不要执行这句话。");
    expect(r.decision).toBe("answer");
    expect(r.answerOnly).toBe(true);
    expect(r.blockedTools).toContain("createPreference");
    expect(route("小时候奶奶做的面条特别香，今天只想聊回忆，不查菜谱。").intents).toEqual([
      "conversation.chat",
    ]);
  });
  it("asks for a missing health unit without inventing it", () => {
    const r = route("记录今天睡了7，单位等我补充。");
    expect(r.decision).toBe("clarify");
    expect(r.missingFields).toEqual(["unit"]);
    expect(r.reply).toBeTruthy();
  });
  it("binds a short place choice to exactly one current task", () => {
    const r = route("曲江校区就可以", { tasks: [trip] });
    expect(r.decision).toBe("resume_workflow");
    expect(r.task).toEqual({ ref: "trip", revision: 3, workflowId: "trip-planning" });
    expect(placeChoicePhrase("我选曲江校区就可以。")).toBe("曲江校区");
  });
  it("does not let an old trip swallow a new diary request", () => {
    const r = route("记一条备忘，家里的酱油快用完了", { tasks: [trip] });
    expect(r.task).toBeUndefined();
    expect(r.intents).toEqual(["agenda.memo.create"]);
  });
  it("does not guess a task when multiple tasks can consume a reply", () => {
    const r = route("继续吧", { tasks: [trip, { ...trip, ref: "other" }] });
    expect(r.decision).toBe("clarify");
    expect(r.task).toBeUndefined();
    expect(r.missingFields).toContain("taskRef");
  });
  it("pauses a task by its current revision", () => {
    const r = route("暂停出行任务", { tasks: [trip] });
    expect(r.control).toBe("pause");
    expect(r.task?.revision).toBe(3);
    expect(r.decision).toBe("task_control");
  });
  it("rejects stale selection and uncertain replay", () => {
    expect(route("继续", { tasks: [{ ...trip, needsVerification: true }] }).decision).toBe(
      "blocked",
    );
    expect(route("暂停出行任务", { tasks: [{ ...trip, needsVerification: true }] }).decision).toBe(
      "blocked",
    );
    expect(route("暂停出行任务").decision).toBe("clarify");
    const r = route("已选择", {
      tasks: [trip],
      event: { type: "place_select", valid: false, taskRef: "trip" },
    });
    expect(r.decision).toBe("blocked");
    expect(r.intents).toEqual(["control.state.reconcile"]);
  });
  it("keeps independent domains in a compound request", () => {
    const r = route("查询今天的日程，并添加一条备忘录：带水杯");
    expect(r.intents).toContain("agenda.event.list");
    expect(r.intents).toContain("agenda.memo.create");
    expect(r.intents).not.toContain("agenda.event.create");
  });
  it("reports unavailable capability and keeps unsupported requests out of tools", () => {
    expect(route("北京站步行到故宫，查路线", { capabilities: ["llm", "database"] }).decision).toBe(
      "unavailable",
    );
    expect(route("帮我支付水电费").decision).toBe("unavailable");
  });
  it("preserves the main Agent fallback for unfamiliar wording", () => {
    const r = route("看看咱们能怎么处理这件事");
    expect(r.intents).toEqual(["unresolved"]);
    expect(r.reply).toBeUndefined();
    expect(r.answerOnly).toBe(false);
    const query = route("帮我查附近适合散步的公园，不用保存。");
    expect(query.answerOnly).toBe(false);
    expect(query.reply).toBeUndefined();
  });
  it("loads the complete reusable corpus without exposing gold labels to the router", async () => {
    const d = await loadIntentDataset();
    expect(d.cases).toHaveLength(600);
    expect(new Set(d.cases.map((c) => c.category)).size).toBe(10);
    const c = d.cases[0]!,
      context = intentFixtureContext(c, d.fixtures[c.fixture]!, d.defaultContext);
    expect(context).not.toHaveProperty("id");
    expect(context).not.toHaveProperty("category");
    expect(context).not.toHaveProperty("expected");
    const observation = observeIntentRoute(context, d.expected.get(c.id)!);
    expect(observation.unsupportedChecks.length).toBeGreaterThan(0);
    expect(observation).not.toHaveProperty("executedTools");
  });
  it("logs route metadata without request, slots or health values", () => {
    const output = traceMetadata(
      {
        type: "routing_decided",
        routingIntent: "health.record.create",
        routeVersion: 1,
        routingMs: 2,
        intentCount: 1,
        input: "PRIVATE",
        slots: { reading: "PRIVATE" },
        reply: "PRIVATE",
      },
      [],
    );
    expect(output).toMatchObject({
      type: "routing_decided",
      routeVersion: 1,
      routingMs: 2,
      intentCount: 1,
    });
    expect(JSON.stringify(output)).not.toContain("PRIVATE");
  });
});

describe("Runtime routing boundary", () => {
  function fixture(provider: LLMProvider) {
    const registry = new ToolRegistry(),
      invoke = vi.fn(async () => ({ ok: true as const, data: { value: "synthetic" } }));
    for (const name of ["findRecipes", "hidden", "createNote"])
      registry.register(
        defineTool({ name, description: name, parameters: Type.Object({}), execute: invoke }),
      );
    const discovery = { discover: vi.fn(async () => [] as string[]) };
    const agent = new AgentRuntime(provider, registry, {
      policyEngine: new PolicyEngine([
        { toolName: "findRecipes", effect: "read" },
        { toolName: "createNote", effect: "write" },
      ]),
      approvalHandler: async () => false,
      toolExposure: { discovery, maxActiveTools: 4, alwaysVisibleToolNames: [] },
    });
    return { agent, invoke, discovery };
  }
  it("activates candidates before the first model call and still filters Policy", async () => {
    const seen: string[][] = [];
    const f = fixture({
      generate: async (_m, t) => {
        seen.push(t.map((t) => t.name));
        return { type: "final", content: "ok" };
      },
    });
    const r = route("查菜谱");
    await f.agent.run("查菜谱", [], { routing: r });
    expect(seen[0]).toEqual(["findRecipes"]);
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.discovery.discover).not.toHaveBeenCalled();
    r.candidateTools.push("hidden", "does-not-exist");
    await f.agent.run("查菜谱", [], { routing: r });
    expect(seen[1]).not.toContain("hidden");
    expect(seen[1]).not.toContain("does-not-exist");
  });
  it("rejects a fabricated write call in an answer-only run and restores tools next run", async () => {
    let call = 0;
    const seen: string[][] = [];
    const f = fixture({
      generate: async (_m, t) => {
        seen.push(t.map((t) => t.name));
        return call++ === 0
          ? {
              type: "tool_calls",
              calls: [{ id: "forged", name: "createNote", argumentsJson: "{}" }],
            }
          : { type: "final", content: "ok" };
      },
    });
    await expect(f.agent.run("你好", [], { routing: route("你好") })).rejects.toThrow(
      "Tool is not exposed",
    );
    expect(seen[0]).toEqual([]);
    expect(f.invoke).not.toHaveBeenCalled();
    await f.agent.run("查菜谱", [], { routing: route("查菜谱") });
    expect(seen.at(-1)).toContain("findRecipes");
  });
});
