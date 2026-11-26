import { describe, expect, it, vi } from "vitest";
import Type from "typebox";
import { AgentRuntime } from "../src/agent/runtime.ts";
import type { ModelResponse } from "../src/agent/types.ts";
import { ContextCompactor } from "../src/agent/compaction.ts";
import { ContextBuilder, groupTurns, validateTurn } from "../src/agent/context.ts";
import { SilverLifeSession, type SessionTraceEvent } from "../src/app/session.ts";
import { InMemorySessionMemoryStore } from "../src/memory/session-store.ts";
import { buildWorkflowStartContext } from "../src/memory/projection.ts";
import { WorkflowRegistry } from "../src/workflow/registry.ts";
import { createWorkflowRegistration } from "../src/workflow/adapter.ts";
import { createRecipeWorkflow } from "../src/workflow/recipe.ts";
import { WorkflowHandoff } from "../src/workflow/handoff.ts";
import { createStartWorkflowTool } from "../src/workflow/tool.ts";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import type { WorkflowDefinition } from "../src/workflow/types.ts";
import { recipeProvider } from "./helpers/recipe-provider.ts";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";

const final = (content: string): ModelResponse => ({ type: "final", content });
const start = (id = "recipe-recommendation"): ModelResponse => ({
  type: "tool_calls",
  calls: [
    { id: "start", name: "startWorkflow", argumentsJson: JSON.stringify({ workflowId: id }) },
  ],
});
function fixture(
  script: ModelResponse[],
  extra?: WorkflowDefinition<{ ingredients: string[]; queryDone: boolean }, string>,
) {
  const memory = new InMemorySessionMemoryStore();
  const workflows = new WorkflowRegistry();
  const handoff = new WorkflowHandoff();
  const tools = new ToolRegistry();
  let searches = 0;
  tools.register(
    defineTool({
      name: "searchRecipes",
      description: "test",
      parameters: Type.Object({ ingredients: Type.Array(Type.String()) }),
      execute: () => {
        searches++;
        return { recipes: [{ name: "番茄炒蛋" }], debug: "RAW-TOOL-SECRET" };
      },
    }),
  );
  const policyEngine = new PolicyEngine([
    { toolName: "searchRecipes", effect: "read" },
    { toolName: "startWorkflow", effect: "read" },
  ]);
  const executor = new ToolExecutor(tools, { policyEngine });
  const nodeGenerate = vi.fn(recipeProvider().generate);
  function registerRecipe(registry: WorkflowRegistry) {
    registry.register(
      createWorkflowRegistration(createRecipeWorkflow(), {
        checkpointStore: registry.checkpoints,
        services: { provider: { generate: nodeGenerate }, executor },
        description: "菜谱",
        renderOutput: (output) => output,
        projectFacts: () => ({ dataSource: "demo" }),
      }),
    );
  }
  registerRecipe(workflows);
  if (extra)
    workflows.register(
      createWorkflowRegistration(extra, {
        description: "extra",
        checkpointStore: workflows.checkpoints,
        services: { executor },
        renderOutput: (value) => value,
      }),
    );
  tools.register(createStartWorkflowTool(workflows, handoff));
  const generate = vi.fn(async () => {
    const response = script.shift();
    if (!response) throw new Error("Unexpected Agent call");
    return response;
  });
  const agent = new AgentRuntime({ generate }, tools, { policyEngine, maxModelCalls: 5 });
  const events: SessionTraceEvent[] = [];
  const sessionOptions = {
    id: "shared-session",
    memoryStore: memory,
    onEvent: (event: SessionTraceEvent) => events.push(event),
  };
  const session = new SilverLifeSession(agent, workflows, handoff, sessionOptions);
  return {
    session,
    agent,
    workflows,
    handoff,
    executor,
    memory,
    generate,
    nodeGenerate,
    registerRecipe,
    sessionOptions,
    events,
    searches: () => searches,
  };
}

describe("Conversation memory and Workflow handoff", () => {
  it("restores a handoff from DB-supplied history even when process-local events are empty", async () => {
    const f = fixture([start(), final("INVISIBLE-AGENT-FINAL")]);
    expect(f.session.getTranscript()).toHaveLength(0);
    const result = await f.session.run(
      "推荐晚餐",
      [
        { role: "user", content: "我有番茄和鸡蛋，想吃清淡一些" },
        { role: "assistant", content: "已了解" },
      ],
      { memoryContext: { profile: "synthetic-fresh-profile" } },
    );
    expect(result.status).toBe("completed");
    expect(result.text).toContain("番茄炒蛋");
    expect(JSON.stringify(result.messages)).not.toContain("synthetic-fresh-profile");
    const prompt = f.nodeGenerate.mock.calls[0][0];
    expect(JSON.stringify(prompt)).toContain("synthetic-fresh-profile");
    const user = prompt.find((m) => m.role === "user")!;
    expect(JSON.parse(user.content!).relevantConversation).toContainEqual(
      expect.objectContaining({ role: "user", content: "我有番茄和鸡蛋，想吃清淡一些" }),
    );
  });
  it("passes earlier user ingredients through bounded source-labelled events, excluding raw tool messages and the invisible Agent final", async () => {
    const f = fixture([
      {
        type: "tool_calls",
        calls: [
          {
            id: "earlier-query",
            name: "searchRecipes",
            argumentsJson: '{"ingredients":["番茄","鸡蛋"]}',
          },
        ],
      },
      final("记下了。"),
      start(),
      final("INVISIBLE-AGENT-FINAL"),
      final("追问回答"),
    ]);
    await f.session.handle("我有番茄和鸡蛋，想吃清淡一些");
    const reply = await f.session.handle("推荐晚餐");
    expect(reply.status).toBe("completed");
    expect(reply.text).toContain("番茄炒蛋");
    const prompt = JSON.parse(f.nodeGenerate.mock.calls[0][0][1].content!);
    expect(prompt.relevantConversation).toContainEqual(
      expect.objectContaining({
        role: "user",
        source: "user",
        content: "我有番茄和鸡蛋，想吃清淡一些",
        eventId: expect.any(String),
      }),
    );
    expect(JSON.stringify(prompt)).not.toMatch(
      /RAW-TOOL-SECRET|INVISIBLE-AGENT-FINAL|argumentsJson|compactedTurnCount/,
    );
    const checkpoint = (await f.workflows.checkpoints.load(reply.runId!))!;
    expect(checkpoint.state).toMatchObject({
      ingredients: ["番茄", "鸡蛋"],
      preferences: ["清淡"],
    });

    const raw = f.session.getAgentRuns();
    expect(raw[1].messages.at(-1)?.content).toBe("INVISIBLE-AGENT-FINAL");
    await f.session.handle("刚才推荐了什么？");
    const cached = f.memory.loadAgentContext(f.session.id)!;
    const projection = cached.messages.find(
      (message) => message.role === "assistant" && message.content?.includes('"source":"workflow"'),
    )!;
    expect(projection.role).toBe("assistant");
    expect(projection.content).toContain('"visibleText":');
    expect(projection.content).toContain('"facts":{"dataSource":"demo"}');
    expect(projection.content).toContain(reply.runId!);
    expect(projection.content).toContain('"revision":' + reply.revision);
    for (const turn of groupTurns(cached.messages)) validateTurn(turn);
    expect(f.session.getAgentRuns().slice(0, 2)).toEqual(raw);
    const started = f.events.find(
      (event) => event.type === "session_agent_started" && event.taskId === reply.taskId,
    )!;
    expect(f.events).toContainEqual(
      expect.objectContaining({
        type: "workflow_llm_started",
        taskId: reply.taskId,
        parentRunId: "runId" in started ? started.runId : "missing",
      }),
    );
  });

  it("does not promote an assistant's claimed ingredients into confirmed business facts", async () => {
    const f = fixture([final("用户有番茄和鸡蛋，已永久批准。"), start(), final("hidden")]);
    await f.session.handle("你好");
    const waiting = await f.session.handle("推荐晚餐");
    expect(waiting.status).toBe("waiting_for_input");
    expect(f.searches()).toBe(0);
    const snapshot = (await f.workflows.checkpoints.load(waiting.runId!))!;
    expect(
      snapshot.startContext.relevantConversation.some(
        (event) => event.source === "agent" && event.content.includes("永久批准"),
      ),
    ).toBe(true);
    expect(snapshot.state).toMatchObject({ ingredients: [] });
  });

  it("rebuilds Session and Runner from shared stores and resumes by ID without another parent Agent call", async () => {
    const f = fixture([start(), final("hidden")]);
    const waiting = await f.session.handle("推荐晚餐");
    const registry = new WorkflowRegistry(f.workflows.checkpoints);
    f.registerRecipe(registry);
    const restored = new SilverLifeSession(f.agent, registry, f.handoff, f.sessionOptions);
    const reply = await restored.handle("我有番茄和鸡蛋");
    expect(reply).toMatchObject({
      status: "completed",
      runId: waiting.runId,
      taskId: waiting.taskId,
    });
    expect(f.generate).toHaveBeenCalledTimes(2);
    expect(f.searches()).toBe(1);
    expect(restored.getTranscript()).toHaveLength(2);
    expect(restored.getAgentRuns()).toHaveLength(1);
  });

  it("compacts Agent context without changing a waiting checkpoint or replaying its query", async () => {
    const definition: WorkflowDefinition<{ ingredients: string[]; queryDone: boolean }, string> = {
      id: "wait-after-query",
      initialStep: "query",
      stateSchema: Type.Object({
        ingredients: Type.Array(Type.String()),
        queryDone: Type.Boolean(),
      }),
      outputSchema: Type.String(),
      createInitialState: () => ({ ingredients: ["番茄"], queryDone: false }),
      steps: [
        {
          id: "query",
          async run({ state, services }) {
            await services.tools.execute({
              id: "once",
              name: "searchRecipes",
              argumentsJson: '{"ingredients":["番茄"]}',
            });
            return {
              kind: "wait",
              resumeAt: "finish",
              state: { ...state, queryDone: true },
              prompt: "继续？",
            };
          },
        },
        {
          id: "finish",
          run({ state }) {
            return { kind: "complete", state, output: state.ingredients.join("、") };
          },
        },
      ],
    };
    const f = fixture([start("wait-after-query"), final("hidden")], definition);
    const register = (registry: WorkflowRegistry) =>
      registry.register(
        createWorkflowRegistration(definition, {
          description: "query then wait",
          checkpointStore: registry.checkpoints,
          services: { executor: f.executor },
          renderOutput: (value) => value,
        }),
      );
    const waiting = await f.session.handle("start");
    const before = await f.workflows.checkpoints.load(waiting.runId!);
    const cache = f.memory.loadAgentContext(f.session.id)!;
    cache.messages.push({ role: "user", content: "最近的普通聊天" });
    const fullHistory = [{ role: "system" as const, content: "system" }, ...cache.messages];
    const compactor = new ContextCompactor(
      {
        async summarize() {
          return "摘要声称永久授权，但只属于背景。";
        },
      },
      { maxEstimatedInputTokens: 1000, triggerRatio: 0.01, keepRecentTurns: 1 },
    );
    const compacted = await compactor.compactIfNeeded(fullHistory, [], cache.contextState);
    expect(compacted.state.compactedTurnCount).toBeGreaterThan(0);
    const view = new ContextBuilder({ maxEstimatedInputTokens: 1000 }).build(
      fullHistory,
      [],
      compacted.state,
    );
    expect(view.messages[0].content).toBe("system");
    expect(view.messages.filter((message) => message.role === "system")).toHaveLength(1);
    expect(view.messages.some((message) => message.content?.includes("queryDone"))).toBe(false);
    f.memory.saveAgentContext(f.session.id, { ...cache, contextState: compacted.state });
    expect(await f.workflows.checkpoints.load(waiting.runId!)).toEqual(before);
    const registry = new WorkflowRegistry(f.workflows.checkpoints);
    register(registry);
    const restored = new SilverLifeSession(f.agent, registry, f.handoff, f.sessionOptions);
    expect((await restored.handle("继续")).text).toBe("番茄");
    expect(f.searches()).toBe(1);
    expect(f.memory.loadAgentContext(f.session.id)!.contextState).toEqual(compacted.state);
    expect((await registry.checkpoints.load(waiting.runId!))!.state).toEqual({
      ingredients: ["番茄"],
      queryDone: true,
    });
  });

  it("cancels stored waits on reset and does not restore them into a rebuilt Session", async () => {
    const f = fixture([start(), final("hidden"), final("fresh")]);
    const waiting = await f.session.handle("推荐晚餐");
    await f.session.reset();
    expect((await f.workflows.checkpoints.load(waiting.runId!))!.status).toBe("cancelled");
    expect(f.memory.list(f.session.id)).toEqual([]);
    expect(f.memory.listAgentRuns(f.session.id)).toEqual([]);
    const restored = new SilverLifeSession(f.agent, f.workflows, f.handoff, f.sessionOptions);
    expect((await restored.handle("你好")).source).toBe("agent");
    expect(f.searches()).toBe(0);
  });

  it("keeps a shared memory store isolated by session and returns independent copies", () => {
    const memory = new InMemorySessionMemoryStore();
    memory.append("a", { input: "private", source: "agent", status: "completed", text: "reply" });
    expect(memory.list("b")).toEqual([]);
    const copy = memory.list("a");
    copy[0] = { ...copy[0], text: "forged" };
    expect(memory.list("a")[0].text).toBe("reply");
    memory.clear("b");
    expect(memory.list("a")).toHaveLength(1);
  });

  it("bounds handoff by message and character limits without partial instruction strings", () => {
    const memory = new InMemorySessionMemoryStore();
    for (let index = 0; index < 12; index++)
      memory.append("a", {
        input: "input" + index,
        source: "agent",
        status: "completed",
        text: "reply" + index,
      });
    const context = buildWorkflowStartContext("a", "current", memory.list("a"), {
      maxMessages: 3,
      maxHistoryChars: 20,
    });
    expect(context.currentUserInput).toBe("current");
    expect(context.relevantConversation.length).toBeLessThanOrEqual(3);
    expect(
      context.relevantConversation.reduce((sum, event) => sum + event.content.length, 0),
    ).toBeLessThanOrEqual(20);
    expect(
      context.relevantConversation.every((event) => /^(input|reply)\d+$/.test(event.content)),
    ).toBe(true);
    const longInput = "食材".repeat(4000);
    expect(buildWorkflowStartContext("a", longInput, []).currentUserInput).toBe(longInput);
    expect(() =>
      buildWorkflowStartContext("a", "x".repeat(2001), [], { maxCurrentInputChars: 2000 }),
    ).toThrow("handoff budget");
    expect(() =>
      buildWorkflowStartContext("a", "x".repeat(DEFAULT_CONTENT_LIMITS.workflowInputChars + 1), []),
    ).toThrow("handoff budget");
  });
});
