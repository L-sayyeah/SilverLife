import { describe, expect, it } from "vitest";

import Type from "typebox";

import { WorkflowRunner } from "../src/workflow/runner.ts";

import { createRecipeWorkflow } from "../src/workflow/recipe.ts";

import type { WorkflowDefinition } from "../src/workflow/types.ts";

import { PolicyEngine } from "../src/policy/engine.ts";

import { ToolRegistry, defineTool } from "../src/tools/registry.ts";

import { ToolExecutor } from "../src/tools/executor.ts";
import { recipeProvider } from "./helpers/recipe-provider.ts";

function createFixture(allowSearch = true) {
  const registry = new ToolRegistry();

  let searchCount = 0;

  registry.register(
    defineTool({
      name: "searchRecipes",
      description: "查询本地菜谱",
      parameters: Type.Object(
        {
          ingredients: Type.Array(Type.String()),
        },
        {
          additionalProperties: false,
        },
      ),

      execute: async ({ ingredients }) => {
        searchCount++;

        if (ingredients.includes("番茄") && ingredients.includes("鸡蛋")) {
          return {
            recipes: [
              {
                name: "番茄炒蛋",
                ingredients,
              },
            ],
          };
        }

        return { recipes: [] };
      },
    }),
  );

  const policyEngine = new PolicyEngine(
    allowSearch
      ? [
          {
            toolName: "searchRecipes",
            effect: "read",
          },
        ]
      : [],
  );

  const executor = new ToolExecutor(registry, { policyEngine });

  const runner = new WorkflowRunner(createRecipeWorkflow(), {
    services: { executor, provider: recipeProvider() },
  });

  return {
    runner,
    getSearchCount: () => searchCount,
  };
}

describe("H3.3 Workflow Runner", () => {
  it("pauses when ingredients are missing", async () => {
    const fixture = createFixture();

    const snapshot = await fixture.runner.run("给我推荐一道晚餐");

    expect(snapshot.status).toBe("waiting_for_input");

    expect(snapshot.stepId).toBe("collect-ingredients");

    expect(snapshot.prompt).toContain("食材");

    expect(fixture.getSearchCount()).toBe(0);
  });

  it("resumes after the user provides ingredients", async () => {
    const fixture = createFixture();

    const waiting = await fixture.runner.run("帮我推荐一道菜");

    expect(waiting.status).toBe("waiting_for_input");

    const completed = await fixture.runner.resume(waiting, "我有番茄和鸡蛋");

    expect(completed.status).toBe("completed");

    expect(completed.output).toContain("番茄炒蛋");

    expect(completed.state.ingredients).toEqual(["番茄", "鸡蛋"]);

    expect(fixture.getSearchCount()).toBe(1);

    expect(completed.runId).toBe(waiting.runId);
    expect(completed.revision).toBeGreaterThan(waiting.revision);
    expect(waiting.state.ingredients).toEqual([]);
    expect(completed.prompt).toBeUndefined();
    expect(completed.stepId).toBeNull();
  });

  it("completes directly when input is sufficient", async () => {
    const fixture = createFixture();

    const result = await fixture.runner.run("我有番茄和鸡蛋，推荐一道菜");

    expect(result.status).toBe("completed");
    expect(result.output).toContain("番茄炒蛋");

    expect(fixture.getSearchCount()).toBe(1);
  });

  it("does not bypass Policy when a tool is denied", async () => {
    const fixture = createFixture(false);

    const result = await fixture.runner.run("我有番茄和鸡蛋");

    expect(result.status).toBe("failed");

    expect(result.error?.code).toBe("RECIPE_SEARCH_FAILED");

    // 核心断言：真实业务函数没有执行
    expect(fixture.getSearchCount()).toBe(0);
  });

  it("does not allow resume after completion", async () => {
    const fixture = createFixture();

    const completed = await fixture.runner.run("我有番茄和鸡蛋");

    await expect(fixture.runner.resume(completed, "再推荐一次")).rejects.toThrow(
      "Workflow is not waiting for input",
    );
  });

  it("supports cancellation before execution", async () => {
    const fixture = createFixture();

    const controller = new AbortController();
    controller.abort();

    const result = await fixture.runner.run("我有番茄和鸡蛋", { signal: controller.signal });

    expect(result.status).toBe("cancelled");

    expect(fixture.getSearchCount()).toBe(0);
  });

  it("supports cancellation before resuming", async () => {
    const fixture = createFixture();

    const waiting = await fixture.runner.run("推荐一道晚餐");

    const controller = new AbortController();
    controller.abort();

    const result = await fixture.runner.resume(waiting, "我有番茄和鸡蛋", {
      signal: controller.signal,
    });

    expect(result.status).toBe("cancelled");
    expect(fixture.getSearchCount()).toBe(0);
  });

  it("limits the number of executed steps", async () => {
    const definition: WorkflowDefinition<{ count: number }, string> = {
      id: "infinite-loop",
      stateSchema: Type.Object({ count: Type.Number() }),
      outputSchema: Type.String(),
      initialStep: "loop",

      createInitialState: () => ({
        count: 0,
      }),

      steps: [
        {
          id: "loop",
          run({ state }) {
            return {
              kind: "next",
              nextStep: "loop",
              state: {
                count: state.count + 1,
              },
            };
          },
        },
      ],
    };

    const runner = new WorkflowRunner(definition, {
      maxStepsPerInvocation: 3,
    });

    const result = await runner.run("start");

    expect(result.status).toBe("failed");

    expect(result.error?.code).toBe("WORKFLOW_STEP_LIMIT");

    expect(result.state.count).toBe(3);
  });

  it("returns a failure without committing state from a throwing step", async () => {
    const runner = new WorkflowRunner<{ values: string[] }, string>({
      id: "throwing-step",
      stateSchema: Type.Object({ values: Type.Array(Type.String()) }),
      outputSchema: Type.String(),
      initialStep: "start",
      createInitialState: () => ({ values: [] }),
      steps: [
        {
          id: "start",
          run({ state }) {
            state.values.push("uncommitted");
            throw new Error("Step failed");
          },
        },
      ],
    });

    const result = await runner.run("start");

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("WORKFLOW_STEP_FAILED");
    expect(result.state.values).toEqual([]);
  });

  it("cancels a pending step and ignores its late result", async () => {
    let markStarted!: () => void;
    let finishStep!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      finishStep = resolve;
    });
    const runner = new WorkflowRunner<{ values: string[] }, string>({
      id: "pending-step",
      stateSchema: Type.Object({ values: Type.Array(Type.String()) }),
      outputSchema: Type.String(),
      initialStep: "start",
      createInitialState: () => ({ values: [] }),
      steps: [
        {
          id: "start",
          async run({ state }) {
            markStarted();
            await finish;
            state.values.push("late");
            return { kind: "complete", state: { ...state }, output: "done" };
          },
        },
      ],
    });
    const controller = new AbortController();
    const pending = runner.run("start", { signal: controller.signal });
    await started;
    controller.abort();

    const cancelled = await pending;
    expect(cancelled.status).toBe("cancelled");

    finishStep();
    await finish;
    expect(cancelled.state.values).toEqual([]);
    expect(cancelled.output).toBeUndefined();
  });

  it("rejects invalid next-step transitions", async () => {
    const definition: WorkflowDefinition<{ value: number }, string> = {
      id: "invalid-transition",
      stateSchema: Type.Object({ value: Type.Number() }),
      outputSchema: Type.String(),
      initialStep: "start",

      createInitialState: () => ({
        value: 0,
      }),

      steps: [
        {
          id: "start",
          run({ state }) {
            return {
              kind: "next",
              nextStep: "missing-step",
              state,
            };
          },
        },
      ],
    };

    const runner = new WorkflowRunner(definition);

    const result = await runner.run("start");

    expect(result.status).toBe("failed");

    expect(result.error?.code).toBe("UNKNOWN_NEXT_STEP");
  });
});
