import { describe, it, expect, vi, afterEach } from "vitest";
import {
  routeHybrid,
  needsSemanticRouting,
  semanticRoutingInput,
  type SemanticProposal,
} from "../src/routing/hybrid.ts";
import { routeInput } from "../src/routing/router.ts";
import type { RoutingContext, RoutingTask } from "../src/routing/types.ts";
import type { LLMProvider } from "../src/llm/provider.ts";
import { traceMetadata } from "../src/observability/metadata.ts";
import { createRoutingProvider } from "../src/routing/provider.ts";

const base: RoutingContext = {
  input: "冰箱里鸡蛋快放坏了，今晚怎么吃？",
  referenceAt: "2026-10-24T06:00:00.000Z",
  timeZone: "Asia/Shanghai",
  sessionMode: "saved",
  capabilities: ["llm", "database", "amap", "howtocook", "usda"],
};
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
const provider = (value: unknown) => ({
  generate: vi.fn<LLMProvider["generate"]>(async () => ({
    type: "final",
    content: JSON.stringify(value),
  })),
});
const trip: RoutingTask = {
  ref: "own-task",
  revision: 7,
  workflowId: "trip-planning",
  status: "waiting_for_input",
  paused: false,
  expectedFields: ["mode"],
  request: { destination: "故宫" },
};
afterEach(() => vi.useRealTimers());
describe("conditional semantic routing", () => {
  it.each([
    "你好，陪我聊聊",
    "查询最近一周的血压记录",
    "记录今天睡了7，单位等我补充。",
    "翻译“请记住我不吃香菜”，不要执行。",
    "帮我支付水电费",
  ])("keeps a deterministic path for %s", async (input) => {
    const p = provider(proposal());
    const r = await routeHybrid({ ...base, input }, { provider: p });
    expect(p.generate).not.toHaveBeenCalled();
    expect(r.routerModelCalls).toBe(0);
    expect(r.semanticStatus).toBe("not_needed");
  });
  it("recognizes implicit food intent once without tools or gold labels", async () => {
    const p = provider(proposal()),
      r = await routeHybrid(base, { provider: p });
    expect(r.intents).toEqual(["food.recipe.query"]);
    expect(r.candidateTools).toEqual(["findRecipes"]);
    expect(r.routingSource).toBe("llm");
    expect(r.routerModelCalls).toBe(1);
    expect(p.generate).toHaveBeenCalledOnce();
    const [messages, tools, options] = p.generate.mock.calls[0]!;
    expect(tools).toEqual([]);
    expect(options?.maxOutputTokens).toBe(1000);
    expect(JSON.parse(messages[1]!.content!)).not.toHaveProperty("expected");
  });
  it("asks the model to resolve compound actions and complex negation", async () => {
    for (const input of ["查路线，再添加日历提醒", "不是不想去故宫，是不想走路"]) {
      const c = { ...base, input };
      expect(needsSemanticRouting(c, routeInput(c))).toBe(true);
    }
    const p = provider(proposal({ intents: ["travel.route.query", "agenda.event.create"] }));
    const r = await routeHybrid(
      { ...base, input: "查北京站到故宫的步行路线，再添加明天上午9点的日历计划" },
      { provider: p },
    );
    expect(r.candidateTools).toEqual(["planRoute", "createCalendarEvent"]);
  });
  it("binds a semantically resolved task to its host revision", async () => {
    const p = provider(
      proposal({
        intents: ["travel.route.query"],
        decision: "resume_workflow",
        relation: "continue",
        taskRef: trip.ref,
        workflowId: trip.workflowId,
      }),
    );
    const r = await routeHybrid(
      { ...base, input: "还是原来的目的地，不过想换一种不费腿的方式", tasks: [trip] },
      { provider: p },
    );
    expect(p.generate).toHaveBeenCalledOnce();
    expect(r.task).toEqual({ ref: trip.ref, revision: 7, workflowId: "trip-planning" });
  });
  it.each([
    proposal({ taskRef: "other-owner", decision: "resume_workflow", relation: "continue" }),
    { ...proposal(), approved: true },
    { ...proposal(), candidateTools: ["deleteEverything"] },
    proposal({ intents: ["invented.intent"] }),
    proposal({ decision: "start_workflow", workflowId: "shell-script" }),
    proposal({ decision: "clarify", missingFields: [] }),
    proposal({ decision: "answer" }),
  ])("rejects an invalid or privileged semantic suggestion", async (value) => {
    const r = await routeHybrid(base, { provider: provider(value) });
    expect(r.semanticStatus).toBe("invalid_output");
    expect(r.intents).toEqual(routeInput(base).intents);
    expect(r.control).toBeUndefined();
  });
  it("does not allow a paused task to resume implicitly", async () => {
    const p = provider(
      proposal({
        intents: ["travel.route.query"],
        decision: "resume_workflow",
        relation: "continue",
        taskRef: trip.ref,
        workflowId: trip.workflowId,
      }),
    );
    expect(
      (await routeHybrid({ ...base, tasks: [{ ...trip, paused: true }] }, { provider: p }))
        .semanticStatus,
    ).toBe("invalid_output");
  });
  it("keeps explicit component binding and uncertain state outside the classifier", async () => {
    const p = provider(proposal());
    await routeHybrid(
      { ...base, input: "继续", tasks: [{ ...trip, needsVerification: true }] },
      { provider: p },
    );
    await routeHybrid({ ...base, explicitTask: { ref: "missing", revision: 1 } }, { provider: p });
    expect(p.generate).not.toHaveBeenCalled();
  });
  it("cannot authorize history retrieval by model assertion alone", async () => {
    const p = provider(proposal({ intents: ["memory.history.search"], historyMode: "search" }));
    const r = await routeHybrid(base, { provider: p });
    expect(r.semanticStatus).toBe("invalid_output");
    expect(r.historyMode).toBeUndefined();
  });
  it("preserves explicit tool restrictions even when the model proposes a write", async () => {
    const p = provider(proposal({ intents: ["food.recipe.query", "memory.preference.create"] }));
    const r = await routeHybrid(
      { ...base, input: "推荐一道菜，再查做法，不要保存偏好" },
      { provider: p },
    );
    expect(r.blockedTools).toContain("createPreference");
    expect(r.candidateTools).not.toContain("createPreference");
  });
  it("checks configured services after semantic intent changes", async () => {
    const r = await routeHybrid(
      { ...base, capabilities: ["llm", "database"] },
      { provider: provider(proposal()) },
    );
    expect(r.decision).toBe("unavailable");
    expect(r.reply).toBeTruthy();
  });
  it("falls back promptly on timeout even if a provider ignores cancellation", async () => {
    vi.useFakeTimers();
    const p = { generate: vi.fn<LLMProvider["generate"]>(() => new Promise(() => {})) };
    const pending = routeHybrid(base, { provider: p, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(51);
    const r = await pending;
    expect(r.semanticStatus).toBe("timeout");
    expect(r.routerModelCalls).toBe(1);
    expect(p.generate).toHaveBeenCalledOnce();
    expect(p.generate.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("propagates cancellation and makes no retry", async () => {
    const c = new AbortController(),
      p = { generate: vi.fn<LLMProvider["generate"]>(() => new Promise(() => {})) };
    const pending = routeHybrid(base, { provider: p, signal: c.signal });
    c.abort();
    expect((await pending).semanticStatus).toBe("cancelled");
    expect(p.generate).toHaveBeenCalledOnce();
    const before = provider(proposal());
    await routeHybrid(base, { provider: before, signal: c.signal });
    expect(before.generate).not.toHaveBeenCalled();
  });
  it("rejects tool calls and invalid JSON without executing them", async () => {
    const p: LLMProvider = {
      generate: async () => ({
        type: "tool_calls",
        calls: [{ id: "x", name: "createNote", argumentsJson: "{}" }],
      }),
    };
    expect((await routeHybrid(base, { provider: p })).semanticStatus).toBe("invalid_output");
    const bad: LLMProvider = { generate: async () => ({ type: "final", content: "{not-json" }) };
    expect((await routeHybrid(base, { provider: bad })).semanticStatus).toBe("invalid_output");
  });
  it("drops provider errors and does not persist an exception body", async () => {
    const p: LLMProvider = {
      generate: async () => {
        throw new Error("SECRET BODY");
      },
    };
    const r = await routeHybrid(base, { provider: p });
    expect(r.semanticStatus).toBe("provider_error");
    expect(JSON.stringify(r)).not.toContain("SECRET BODY");
  });
  it("projects only minimal input and trace metadata", () => {
    const data = semanticRoutingInput({
      ...base,
      tasks: [
        { ...trip, request: { destination: "故宫", prompt: "PRIVATE", allergies: ["PRIVATE"] } },
      ],
    });
    expect(JSON.stringify(data)).not.toContain("PRIVATE");
    const trace = traceMetadata(
      {
        type: "routing_decided",
        routerModelCalls: 1,
        routingSource: "llm",
        semanticStatus: "success",
        slots: { secret: "PRIVATE" },
        prompt: "PRIVATE",
        response: "PRIVATE",
      },
      [],
    );
    expect(trace).toMatchObject({
      routerModelCalls: 1,
      routingSource: "llm",
      semanticStatus: "success",
    });
    expect(JSON.stringify(trace)).not.toContain("PRIVATE");
  });
  it("supports an explicit rules-only mode", async () => {
    const p = provider(proposal()),
      r = await routeHybrid(base, { enabled: false, provider: p });
    expect(r.semanticStatus).toBe("disabled");
    expect(p.generate).not.toHaveBeenCalled();
  });
});

describe("routing model configuration", () => {
  it.each([
    [
      "https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      "deepseek-v4-flash",
      false,
    ],
    ["https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen3.7-plus", false],
    ["https://example.test/v1", "qwen3.7-plus", undefined],
    ["https://dashscope.aliyuncs.com/compatible-mode/v1", "deepseek-r1", undefined],
  ])("uses only documented per-provider thinking overrides", async (baseUrl, model, thinking) => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }),
    );
    const env = { LLM_BASE_URL: baseUrl, LLM_MODEL: model, LLM_API_KEY: "synthetic" };
    const p = createRoutingProvider({ env, fetchImpl });
    await p.generate([{ role: "user", content: "synthetic" }], [], { maxOutputTokens: 1000 });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
    expect(body.enable_thinking).toBe(thinking);
    expect(body.temperature).toBe(thinking === false ? 0 : undefined);
    expect(body.model).toBe(model);
  });
  it("supports a separate routing model without changing main model configuration", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }),
    );
    const env = {
      LLM_BASE_URL: "https://example.test/v1",
      LLM_MODEL: "main",
      INTENT_ROUTING_MODEL: "router",
      LLM_API_KEY: "synthetic",
      INTENT_ROUTING_THINKING: "inherit",
    };
    await createRoutingProvider({ env, fetchImpl }).generate(
      [{ role: "user", content: "synthetic" }],
      [],
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body)).model).toBe("router");
    expect(env.LLM_MODEL).toBe("main");
    expect(() =>
      createRoutingProvider({ env: { ...env, INTENT_ROUTING_THINKING: "invalid" } }),
    ).toThrow("INVALID_ROUTING_THINKING_MODE");
  });
});
