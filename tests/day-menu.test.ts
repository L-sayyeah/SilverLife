import { describe, it, expect } from "vitest";
import {
  buildDayMenu,
  requestedMealPeriod,
  mealPreferences,
} from "../src/domains/meals/day-menu.ts";
import { projectRecipes } from "../src/domains/meals/projection.ts";
import { createPlanningTools, PLANNING_NAMES } from "../src/tools/domain-tools/planning.ts";
import { BusinessResultStore } from "../src/domains/results.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { planningFixture } from "./helpers/planning-fixture.ts";
import { howtocookRecipe } from "./helpers/howtocook-fixture.ts";
import { routeInput } from "../src/routing/router.ts";

export const dailyInput = "给我制定一天的菜谱，我牙口不好，想吃清淡的";
const recipeData = (query: string) => ({
  ...howtocookRecipe,
  id: `synthetic-${query}`,
  name: query + "的做法",
});
const constraints = { peopleCount: 1, allergies: [], avoidItems: [], sources: ["current_request"] };
async function harness(input = dailyInput, source: (q: string) => unknown = recipeData) {
  const f = planningFixture({ recipeForQuery: source }),
    remote = new ToolRegistry(),
    mcp = await f.setup(remote),
    results = new BusinessResultStore("daily-test"),
    registry = new ToolRegistry(),
    published: string[] = [];
  let requestId = "first";
  const policy = new PolicyEngine([
    ...mcp.policyRules,
    ...PLANNING_NAMES.map((toolName) => ({ toolName, effect: "read" as const })),
  ]);
  for (const tool of createPlanningTools({
    catalog: mcp.tools,
    executor: new ToolExecutor(remote, {
      policyEngine: policy,
      resultBudget: { maxOutputChars: 516096 },
    }),
    results,
    context: () => ({ requestId, input }),
    published: (id) => published.push(id),
  }))
    registry.register(tool);
  const executor = new ToolExecutor(registry, { policyEngine: policy });
  return {
    f,
    results,
    published,
    next() {
      requestId = "next";
    },
    close: () => mcp.close(),
    async call(name: string, args: unknown, signal?: AbortSignal) {
      return JSON.parse(
        (
          await executor.execute(
            { id: "daily", name, argumentsJson: JSON.stringify(args) },
            { signal },
          )
        ).content,
      );
    },
  };
}
describe("one day menu regression", () => {
  it("routes the reported sentence to a day menu without forcing a week or another model", () => {
    const decision = routeInput({
      input: dailyInput,
      referenceAt: "2026-10-25T03:00:00Z",
      timeZone: "Asia/Shanghai",
      capabilities: ["howtocook", "llm"],
    });
    expect(decision.intents).toEqual(["food.menu.plan"]);
    expect(decision.decision).toBe("agent_tools");
    expect(decision.candidateTools).toEqual(["planMeals"]);
    expect(decision.slots.period).toBe("day");
    expect(decision.routerModelCalls).toBe(0);
    expect(mealPreferences(dailyInput)).toEqual(["软烂易咀嚼", "清淡"]);
    expect(requestedMealPeriod("帮我安排一周菜单")).toBe("week");
  });
  it("redirects individual searches for a day plan, performs four bounded reads and publishes only one menu", async () => {
    const h = await harness();
    try {
      expect((await h.call("findRecipes", { query: "小米粥" })).data.status).toBe(
        "use_menu_planner",
      );
      expect(h.f.calls).toHaveLength(0);
      const answer = await h.call("planMeals", { period: "week" });
      expect(answer.ok).toBe(true);
      expect(answer.data.period).toBe("day");
      expect(answer.data.days).toHaveLength(1);
      expect(answer.data.days[0].meals.map((m: { meal: string }) => m.meal)).toEqual([
        "breakfast",
        "lunch",
        "dinner",
      ]);
      expect(answer.data.constraints).toMatchObject({
        peopleCount: 1,
        allergies: [],
        preferences: ["软烂易咀嚼", "清淡"],
      });
      expect(h.f.calls).toHaveLength(4);
      expect(h.f.calls.every((c) => c.name === "mcp_howtocook_getRecipeById")).toBe(true);
      expect(h.published).toHaveLength(1);
      expect(await h.results.list()).toHaveLength(1);
      const repeat = await h.call("planMeals", { period: "day" });
      expect(repeat.data.resultId).toBe(answer.data.resultId);
      expect(h.f.calls).toHaveLength(4);
      expect(h.published).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
  it("deduplicates a shared dish across meals and rechecks it in a new request", async () => {
    const h = await harness();
    try {
      const args = {
        period: "day",
        dayMeals: { breakfast: ["小米粥"], lunch: ["清蒸南瓜"], dinner: ["小米粥"] },
      };
      expect((await h.call("planMeals", args)).ok).toBe(true);
      expect(h.f.calls).toHaveLength(2);
      h.next();
      await h.call("planMeals", args);
      expect(h.f.calls).toHaveLength(4);
      expect(h.published).toHaveLength(2);
    } finally {
      await h.close();
    }
  });
  it("does not publish any empty recipes or menu when the provider has no verified matches", async () => {
    const h = await harness(dailyInput, () => ({ message: "no matching recipe", recipes: [] }));
    try {
      const outcome = await h.call("planMeals", {});
      expect(outcome.ok).toBe(false);
      expect(outcome.error.code).toBe("DAY_MENU_NOT_FOUND");
      expect(h.published).toEqual([]);
      expect(await h.results.list()).toEqual([]);
      await h.call("planMeals", {});
      expect(h.f.calls).toHaveLength(4);
    } finally {
      await h.close();
    }
  });
  it("caches no-match single searches without creating cards or indefinitely trying new aliases", async () => {
    const h = await harness("查一个菜谱", () => ({ recipes: [] }));
    try {
      for (let i = 0; i < 4; i++)
        expect((await h.call("findRecipes", { query: "不存在" })).data.status).toBe("no_match");
      expect(h.f.calls).toHaveLength(1);
      expect(await h.results.list()).toEqual([]);
      for (let i = 0; i < 7; i++) await h.call("findRecipes", { query: `别名${i}` });
      const exhausted = await h.call("findRecipes", { query: "再试一个" });
      expect(exhausted.error.code).toBe("RECIPE_SEARCH_LIMIT");
      expect(h.f.calls).toHaveLength(8);
    } finally {
      await h.close();
    }
  });
  it("reuses a successful single recipe card for duplicate calls in one request", async () => {
    const h = await harness("查小米粥的做法");
    try {
      const a = await h.call("findRecipes", { query: "小米粥" });
      const b = await h.call("findRecipes", { query: "小米粥" });
      expect(a.data.resultId).toBe(b.data.resultId);
      expect(h.f.calls).toHaveLength(1);
      expect(h.published).toHaveLength(1);
    } finally {
      await h.close();
    }
  });
  it("marks a missing dish and never substitutes an unrelated single returned recipe", async () => {
    const h = await harness(dailyInput, (q) => (q === "小米粥" ? howtocookRecipe : recipeData(q)));
    try {
      const a = await h.call("planMeals", {});
      expect(a.data.unavailableRecipes).toEqual(["小米粥"]);
      expect(a.data.days[0].meals[0].recipes).toEqual([]);
      expect(h.published).toHaveLength(1);
      expect(a.data.missing).toContain("some_meals_missing_or_excluded");
    } finally {
      await h.close();
    }
  });
  it("limits concurrent reads to two and rejects cancellation before a menu can be returned", async () => {
    const controller = new AbortController();
    let running = 0,
      maximum = 0;
    const lookup = async (query: string) => {
      running++;
      maximum = Math.max(maximum, running);
      await new Promise((resolve) => setTimeout(resolve, 2));
      running--;
      return projectRecipes(recipeData(query), "synthetic", constraints).recipes;
    };
    const m = await buildDayMenu({ constraints, lookup });
    expect(m.days).toHaveLength(1);
    expect(maximum).toBe(2);
    const cancelled = buildDayMenu({
      constraints,
      signal: controller.signal,
      lookup: async (q) => {
        controller.abort();
        return lookup(q);
      },
    });
    await expect(cancelled).rejects.toThrow();
  });
});
