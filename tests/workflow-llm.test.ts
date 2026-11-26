import { describe, expect, it, vi } from "vitest";
import Type from "typebox";
import { WorkflowRunner } from "../src/workflow/runner.ts";
import { createRecipeWorkflow } from "../src/workflow/recipe.ts";
import type { WorkflowRunnerOptions } from "../src/workflow/types.ts";
import type { WorkflowTraceEvent } from "../src/workflow/trace.ts";
import type { LLMProvider } from "../src/llm/provider.ts";
import type { ModelResponse } from "../src/agent/types.ts";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { LLMRequestError } from "../src/llm/errors.ts";

const extracted = {
  type: "final",
  content: '{"ingredients":["番茄","鸡蛋"],"preferences":[]}',
} satisfies ModelResponse;
const selected = {
  type: "final",
  content: '{"selectedRecipeNames":["番茄炒蛋"]}',
} satisfies ModelResponse;
function fixture(
  responses: ModelResponse[],
  options: WorkflowRunnerOptions = {},
  replacement?: LLMProvider,
) {
  let searches = 0;
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      name: "searchRecipes",
      description: "查询",
      parameters: Type.Object({ ingredients: Type.Array(Type.String()) }),
      execute: () => {
        searches++;
        return { recipes: [{ name: "番茄炒蛋" }] };
      },
    }),
  );
  const generate = vi.fn<LLMProvider["generate"]>(
    replacement?.generate ??
      (async () => {
        const response = responses.shift();
        if (!response) throw new Error("Unexpected call");
        return response;
      }),
  );
  const executor = new ToolExecutor(tools, {
    policyEngine: new PolicyEngine([{ toolName: "searchRecipes", effect: "read" }]),
  });
  const runner = new WorkflowRunner(createRecipeWorkflow(), {
    services: { provider: { generate }, executor },
    ...options,
  });
  const events: WorkflowTraceEvent[] = [];
  return {
    runner,
    generate,
    events,
    run: (input = "我有番茄和鸡蛋") =>
      runner.run(input, {
        sessionId: "test-session",
        taskId: "task",
        parentRunId: "parent",
        onEvent: (event) => events.push(event),
      }),
    searches: () => searches,
  };
}

describe("Controlled Workflow LLM nodes", () => {
  it("retains safe service error codes before executing business tools", async () => {
    const f = fixture(
      [],
      {},
      {
        generate: async () => {
          throw new LLMRequestError(403, true);
        },
      },
    );
    const result = await f.run();
    expect(result).toMatchObject({ status: "failed", error: { code: "LLM_FREE_QUOTA_EXHAUSTED" } });
    expect(result.error?.message).toContain("免费额度");
    expect(f.searches()).toBe(0);
  });
  it("uses the injected Provider twice with zero tools and validates the resulting recommendation", async () => {
    const f = fixture([extracted, selected]);
    const result = await f.run();
    expect(result).toMatchObject({
      status: "completed",
      state: { selectedRecipeNames: ["番茄炒蛋"] },
      usage: { modelCalls: 2, toolCalls: 1 },
    });
    expect(f.searches()).toBe(1);
    expect(result.usage.modelInputTokens).toBeGreaterThan(0);
    expect(result.usage.modelOutputChars).toBe(extracted.content.length + selected.content.length);
    expect(f.generate.mock.calls.map((call) => call[1])).toEqual([[], []]);
    const instruction = f.generate.mock.calls[0][0][0].content!;
    expect(instruction).toContain('"required":["ingredients","preferences"]');
    expect(instruction).toContain('"additionalProperties":false');
    expect(JSON.parse(f.generate.mock.calls[1][0][1].content!)).toEqual({
      node: "select-recipe",
      ingredients: ["番茄", "鸡蛋"],
      preferences: [],
      recipeNames: ["番茄炒蛋"],
    });
    expect(f.events.filter((event) => event.type === "workflow_llm_started")).toHaveLength(2);
    expect(
      f.events.every((event) => event.taskId === "task" && event.parentRunId === "parent"),
    ).toBe(true);
    expect(JSON.stringify(f.events)).not.toMatch(
      /番茄|鸡蛋|"ingredients":|"preferences":|argumentsJson/,
    );
  });
  it("reports no suitable recipe when the selector cannot confirm a candidate", async () => {
    const f = fixture([extracted, { type: "final", content: '{"selectedRecipeNames":[]}' }]);
    const result = await f.run();
    expect(result.status).toBe("completed");
    expect(result.output).toContain("没有找到符合这些条件");
    expect(result.output).not.toContain("可以参考：");
    expect(result.state.selectedRecipeNames).toEqual([]);
  });

  it.each([
    ["not json", "WORKFLOW_LLM_INVALID_JSON"],
    ['{"ingredients":"番茄","preferences":[]}', "WORKFLOW_LLM_INVALID_OUTPUT"],
    ['{"ingredients":[],"preferences":[],"approved":true}', "WORKFLOW_LLM_INVALID_OUTPUT"],
    ['{"ingredients":["龙虾"],"preferences":[]}', "RECIPE_INPUT_UNGROUNDED"],
  ])("rejects invalid extraction before business tools: %s", async (content, code) => {
    const f = fixture([{ type: "final", content }]);
    const result = await f.run();
    expect(result).toMatchObject({ status: "failed", error: { code }, state: { ingredients: [] } });
    expect(f.searches()).toBe(0);
    expect(f.generate).toHaveBeenCalledTimes(1);
  });

  it("rejects invented recommendations after search without retrying the tool", async () => {
    const f = fixture([
      extracted,
      { type: "final", content: '{"selectedRecipeNames":["龙虾大餐"]}' },
    ]);
    expect((await f.run()).error?.code).toBe("RECIPE_SELECTION_UNGROUNDED");
    expect(f.searches()).toBe(1);
    expect(f.generate).toHaveBeenCalledTimes(2);
  });

  it("rejects a model ToolCall instead of executing it", async () => {
    const f = fixture([
      {
        type: "tool_calls",
        calls: [
          { id: "injected", name: "searchRecipes", argumentsJson: '{"ingredients":["鸡蛋"]}' },
        ],
      },
    ]);
    expect((await f.run()).error?.code).toBe("WORKFLOW_LLM_TOOL_CALL_REJECTED");
    expect(f.searches()).toBe(0);
  });

  it.each([
    [{ maxModelInputTokens: 1 }, "WORKFLOW_LLM_INPUT_LIMIT", 0],
    [{ maxModelOutputChars: 5 }, "WORKFLOW_LLM_OUTPUT_LIMIT", 1],
    [{ maxModelCallsPerInvocation: 0 }, "WORKFLOW_LLM_CALL_LIMIT", 0],
  ] as const)("enforces LLM budget %j", async (options, code, calls) => {
    const f = fixture([extracted], options);
    const result = await f.run();
    expect(result.error?.code).toBe(code);
    expect(f.generate).toHaveBeenCalledTimes(calls);
    expect(f.searches()).toBe(0);
  });

  it("counts model calls across nodes of one invocation", async () => {
    const f = fixture([extracted, selected], { maxModelCallsPerInvocation: 1 });
    expect((await f.run()).error?.code).toBe("WORKFLOW_LLM_CALL_LIMIT");
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.searches()).toBe(1);
  });

  it("times out an uncooperative Provider and propagates its abort signal", async () => {
    const f = fixture([], { modelTimeoutMs: 10 }, { generate: async () => new Promise(() => {}) });
    expect((await f.run()).error?.code).toBe("WORKFLOW_LLM_TIMEOUT");
    expect(f.generate.mock.calls[0][2]?.signal?.aborted).toBe(true);
    expect(f.searches()).toBe(0);
    expect(f.events).toContainEqual(
      expect.objectContaining({ type: "workflow_llm_failed", errorCode: "WORKFLOW_LLM_TIMEOUT" }),
    );
  });

  it("cancels an in-progress LLM call and ignores a late answer", async () => {
    let resolve!: (response: ModelResponse) => void;
    const f = fixture(
      [],
      {},
      {
        generate: () =>
          new Promise((done) => {
            resolve = done;
          }),
      },
    );
    const controller = new AbortController();
    const pending = f.runner.run("我有番茄和鸡蛋", {
      signal: controller.signal,
      onEvent: (event) => f.events.push(event),
    });
    await vi.waitFor(() => expect(f.generate).toHaveBeenCalledTimes(1));
    controller.abort();
    const result = await pending;
    expect(result.status).toBe("cancelled");
    expect(f.generate.mock.calls[0][2]?.signal?.aborted).toBe(true);
    resolve(extracted);
    await Promise.resolve();
    expect(f.searches()).toBe(0);
    expect(result.state.ingredients).toEqual([]);
    expect(f.events.filter((event) => event.type === "workflow_llm_finished")).toHaveLength(0);
  });

  it("reports Provider failure without storing the sensitive error or model output in trace", async () => {
    const f = fixture(
      [],
      {},
      {
        async generate() {
          throw new Error("private-token secret-profile");
        },
      },
    );
    const result = await f.run();
    expect(result.error?.code).toBe("WORKFLOW_LLM_FAILED");
    expect(JSON.stringify([result.error, f.events])).not.toContain("private-token");
    expect(f.searches()).toBe(0);
  });
});
