import { loadProjectEnv } from "../src/config/env.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { createHowToCookMcpConfig } from "../src/mcp/howtocook.ts";
import { createAmapMcpConfig } from "../src/mcp/amap.ts";
import { createUsdaMcpConfig } from "../src/mcp/usda.ts";
import { BusinessResultStore } from "../src/domains/results.ts";
import { createPlanningTools, PLANNING_NAMES } from "../src/tools/domain-tools/planning.ts";
import type { McpServerConfig } from "../src/mcp/types.ts";
import { WorkflowRunner } from "../src/workflow/runner.ts";
import { createTripPlanningWorkflow } from "../src/workflow/planning.ts";

loadProjectEnv();
let stage = "configuration";
try {
  const configs: McpServerConfig[] = [];
  const tripOnly = process.argv.includes("--amap-trip");
  if (!tripOnly && process.env.HOWTOCOOK_MCP_URL?.trim()) configs.push(createHowToCookMcpConfig());
  if (process.env.AMAP_MAPS_API_KEY?.trim()) configs.push(createAmapMcpConfig());
  if (!tripOnly && process.env.USDA_MCP_URL?.trim()) configs.push(createUsdaMcpConfig());
  if (!configs.length) throw new Error("NO_SERVICE");
  const raw = new ToolRegistry();
  stage = "schema discovery";
  const mcp = await attachMcpToHarness({ registry: raw, servers: configs });
  try {
    const registry = new ToolRegistry(),
      results = new BusinessResultStore("smoke"),
      policy = new PolicyEngine([
        ...mcp.policyRules,
        ...PLANNING_NAMES.map((toolName) => ({ toolName, effect: "read" as const })),
      ]);
    for (const t of createPlanningTools({
      catalog: mcp.tools,
      executor: new ToolExecutor(raw, {
        policyEngine: policy,
        timeoutMs: 12000,
        resultBudget: { maxOutputChars: 516096 },
      }),
      results,
      context: () => ({ requestId: "smoke", input: "合成只读核验" }),
    }))
      registry.register(t);
    const executor = new ToolExecutor(registry, { policyEngine: policy, timeoutMs: 30000 });
    const checks = [
      ...(registry.get("findRecipes")
        ? [
            { name: "findRecipes", args: { query: "西红柿炒鸡蛋" } },
            { name: "planMeals", args: { peopleCount: 1, allergies: [], avoidItems: [] } },
          ]
        : []),
      ...(registry.get("planRoute")
        ? [
            {
              name: "planRoute",
              args: {
                origin: "116.397428,39.90923",
                destination: "116.407428,39.91923",
                city: "北京",
                mode: "walking",
              },
            },
          ]
        : []),
      ...(registry.get("searchNutrition")
        ? [{ name: "searchNutrition", args: { query: "egg", pageSize: 2 } }]
        : []),
    ];
    for (const check of tripOnly ? [] : checks) {
      stage = check.name;
      const started = Date.now(),
        r = JSON.parse(
          (
            await executor.execute({
              id: check.name,
              name: check.name,
              argumentsJson: JSON.stringify(check.args),
            })
          ).content,
        );
      if (r.ok !== true || typeof r.data.resultId !== "string")
        throw new Error("PROJECTION_FAILED");
      const result = await results.get(r.data.resultId),
        d = result.data;
      if (
        d.kind === "recipes" &&
        (!d.recipes.length || !d.recipes[0]!.steps.length || !d.recipes[0]!.ingredients.length)
      )
        throw new Error("RECIPE_INCOMPLETE");
      if (d.kind === "nutrition" && !d.foods.length) throw new Error("FOOD_IDENTITY_MISSING");
      console.log(
        `[B3 MCP] ${check.name}: PASS (${Date.now() - started} ms; ${JSON.stringify(d).length} projected characters; ${d.missing.length} missing-state markers)`,
      );
      if (d.kind === "nutrition" && d.foods.length >= 2 && registry.get("compareNutrition")) {
        stage = "compareNutrition";
        const comparison = JSON.parse(
          (
            await executor.execute({
              id: "compare-nutrition",
              name: "compareNutrition",
              argumentsJson: JSON.stringify({
                fdcIds: d.foods.slice(0, 2).map((f) => f.fdcId),
                nutrients: [1003, 1004, 1008],
                quantity: 100,
                unit: "g",
              }),
            })
          ).content,
        );
        if (comparison.ok !== true || !comparison.data.values?.length || !comparison.data.basis)
          throw new Error("NUTRITION_FORMAT_UNSUPPORTED");
        console.log(
          "[B3 MCP] compareNutrition: PASS (food identities, common weight basis, values and units)",
        );
      }
    }
    if (registry.get("planRoute")) {
      stage = "name/address transit workflow";
      let modelCalls = 0;
      const timeContext = { referenceAt: new Date().toISOString(), timeZone: "Asia/Shanghai" };
      const runner = new WorkflowRunner(createTripPlanningWorkflow(), {
        services: {
          executor,
          provider: {
            generate: async () => {
              modelCalls++;
              return {
                type: "final",
                content: JSON.stringify({
                  origin: "",
                  destination: "北京故宫",
                  city: "北京",
                  mode: "",
                }),
              };
            },
          },
        },
      });
      const first = await runner.run(
        "请启动出行规划流程，安排去北京故宫的行程，起点和交通方式我稍后补充。",
        { timeContext },
      );
      if (first.status !== "waiting_for_input") throw new Error("INITIAL_COLLECTION_FAILED");
      const choices = await runner.resumeById(
        first.runId,
        first.revision,
        "我打算从西安北站到西安交通大学，坐地铁或者公交，时间是明天上午9点钟",
        { timeContext },
      );
      if (choices.status !== "waiting_for_input" || !choices.state.choiceResultId)
        throw new Error("PLACE_CHOICES_MISSING");
      const r = await results.get(choices.state.choiceResultId);
      if (r.data.kind !== "place_choices") throw new Error("PLACE_CHOICES_MISSING");
      const origin = r.data.origins.find((p) => p.name === "西安北站"),
        destination = r.data.destinations.find((p) => p.name.includes("兴庆校区"));
      if (!origin || !destination) throw new Error("EXPECTED_CAMPUS_MISSING");
      console.log(
        `[B3 MCP] Place choices: PASS (${r.data.origins.length} origin, ${r.data.destinations.length} destination; name/address selection)`,
      );
      const route = await runner.resumeById(choices.runId, choices.revision, "兴庆校区", {
        timeContext,
        selection: { resultId: r.id, originId: origin.id, destinationId: destination.id },
      });
      if (route.status !== "completed" || !route.output?.resultId || modelCalls !== 1)
        throw new Error("TRANSIT_WORKFLOW_FAILED");
      const d = (await results.get(route.output.resultId)).data;
      if (
        d.kind !== "route" ||
        !d.alternatives.length ||
        !d.alternatives[0]!.instructions.length ||
        d.departure?.time !== "09:00"
      )
        throw new Error("TRANSIT_GUIDANCE_MISSING");
      console.log(
        `[B3 MCP] Named transit workflow: PASS (${d.alternatives.length} alternatives; ${d.alternatives[0]!.instructions.length} guidance steps; departure time preserved; no model call for selection)`,
      );
    }
  } finally {
    await mcp.close();
    console.log("[B3 MCP] Connections closed");
  }
} catch {
  console.error(`[B3 MCP] FAILED at: ${stage}; no private endpoint, key or result body logged.`);
  process.exitCode = 1;
}
// Read-only one-shot probe: all owned MCP close promises above have settled.
// SDK/background HTTP timers must not keep this diagnostic command open indefinitely.
process.exit(process.exitCode ?? 0);
