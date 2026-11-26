import { randomUUID, createHash } from "node:crypto";
import Type from "typebox";
import { defineTool, ToolExecutionError, type RegisteredTool } from "../registry.ts";
import type { DiscoveredMcpTool } from "../../mcp/types.ts";
import type { ToolExecutor } from "../executor.ts";
import {
  BusinessResultStore,
  resultSummary,
  modelBusinessDetail,
  type BusinessData,
} from "../../domains/results.ts";
import {
  projectMenu,
  projectRecipes,
  projectNutrition,
  record,
} from "../../domains/meals/projection.ts";
import type { MealConstraints } from "../../domains/meals/types.ts";
import { ToolResultCache } from "../result-cache.ts";
import { createRouteTool } from "./travel.ts";
import { createTaskFormTool } from "./task-form.ts";
import { foodRestrictions } from "../../domains/meals/preferences.ts";
import {
  buildDayMenu,
  mealPreferences,
  requestedMealPeriod,
} from "../../domains/meals/day-menu.ts";

export const PLANNING_NAMES = [
  "findRecipes",
  "planMeals",
  "replaceMeal",
  "planRoute",
  "readBusinessResult",
  "searchNutrition",
  "getNutrition",
  "compareNutrition",
  "requestTaskForm",
] as const;
export function coveredPlanningTool(e: DiscoveredMcpTool): boolean {
  return (
    e.serverId === "howtocook" ||
    (e.serverId === "amap" &&
      [
        "maps_geo",
        "maps_text_search",
        "maps_search_detail",
        "maps_direction_walking",
        "maps_direction_driving",
        "maps_direction_transit_integrated",
      ].includes(e.remoteName)) ||
    e.serverId === "usda"
  );
}
const short = Type.String({ minLength: 1, maxLength: 200 });
const words = Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
  maxItems: 16,
  uniqueItems: true,
});
export function createPlanningTools(options: {
  catalog: readonly DiscoveredMcpTool[];
  executor: ToolExecutor;
  results: BusinessResultStore;
  context: () => {
    requestId: string;
    taskId?: string;
    input: string;
    referenceAt?: string;
    timeZone?: string;
  };
  preferences?: () => Promise<{ text: string; source: string }[]>;
  published?: (id: string) => void;
  called?: (name: string, args: Record<string, unknown>) => void;
  requestInput?: (resultId: string) => void;
  readConversationResult?: (ref: string) => unknown;
}): RegisteredTool[] {
  const resultCache = new ToolResultCache();
  let requestScope = "";
  const published = new Map<string, Record<string, unknown>>();
  const recipeReads = new Map<string, Promise<{ text: string; tool: string }>>();
  const scope = () => {
    const id = options.context().requestId;
    if (id === "local" || id === "read") return false;
    if (id !== requestScope) {
      requestScope = id;
      published.clear();
      recipeReads.clear();
    }
    return true;
  };
  const entry = (server: string, remote: string) =>
    options.catalog.find((e) => e.serverId === server && e.remoteName === remote);
  const call = async (
    server: string,
    remote: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const e = entry(server, remote);
    if (!e)
      throw new ToolExecutionError("BUSINESS_SERVICE_UNAVAILABLE", "相应服务尚未配置或不可用。");
    let cached = false;
    const m = await options.executor.execute(
      { id: randomUUID(), name: e.localName, argumentsJson: JSON.stringify(args) },
      {
        signal,
        resultCache,
        onCacheHit: () => {
          cached = true;
        },
      },
    );
    if (!cached) options.called?.(e.localName, args);
    if (signal?.aborted) throw new ToolExecutionError("BUSINESS_QUERY_CANCELLED", "查询已取消。");
    const outcome = record(JSON.parse(m.content));
    if (outcome.ok !== true)
      throw new ToolExecutionError("BUSINESS_QUERY_FAILED", "查询失败，请调整条件或稍后重试。");
    const data = record(outcome.data);
    if (typeof data.text !== "string")
      throw new ToolExecutionError("BUSINESS_FORMAT_UNSUPPORTED", "返回格式暂不支持。");
    return { text: data.text, tool: remote };
  };
  const json = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      throw new ToolExecutionError(
        "BUSINESS_FORMAT_UNSUPPORTED",
        "服务返回格式暂不支持，未生成不完整的结果卡。",
      );
    }
  };
  const publish = async (data: BusinessData) => {
    const cacheable = scope();
    if (
      (data.kind === "recipes" && !data.recipes.length) ||
      (data.kind === "menu" && !data.days.some((d) => d.meals.some((m) => m.recipes.length)))
    )
      return {
        status: "no_match",
        message: "未找到可核实的菜谱，没有生成空卡片。请停止重复查询，说明未找到的内容。",
      };
    const key = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    const existing = cacheable ? published.get(key) : undefined;
    if (existing) return existing;
    const ctx = options.context();
    const r = await options.results.put(data, ctx.requestId, ctx.taskId);
    if (data.kind === "place_choices" || data.kind === "task_form") options.requestInput?.(r.id);
    options.published?.(r.id);
    const result = {
      resultId: r.id,
      ...record(resultSummary(data)),
      details: "完整食材、做法或路线步骤在对应消息的可展开卡中；需要读取时调用readBusinessResult。",
    };
    if (cacheable && published.size < 32) published.set(key, result);
    return result;
  };
  const recipeRead = (remote: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    if (!scope()) return call("howtocook", remote, args, signal);
    const key = JSON.stringify([remote, args]);
    let promise = recipeReads.get(key);
    if (!promise) {
      const limit = requestedMealPeriod(options.context().input) === "day" ? 6 : 8;
      if (recipeReads.size >= limit)
        throw new ToolExecutionError(
          "RECIPE_SEARCH_LIMIT",
          "本轮已查过足够的候选，请利用已有结果回答；不要继续换词搜索。",
        );
      promise = call("howtocook", remote, args, signal);
      recipeReads.set(key, promise);
    }
    return promise;
  };
  const constraints = async (args: {
    peopleCount?: number;
    allergies?: string[];
    avoidItems?: string[];
    cookingPreferences?: ("soft" | "light")[];
  }): Promise<MealConstraints> => {
    const prefs = (await options.preferences?.()) ?? [];
    const previous = (await options.results.latest(["recipes", "menu"]))?.data;
    const prior =
      previous && (previous.kind === "recipes" || previous.kind === "menu")
        ? previous.constraints
        : undefined;
    const userConstraints = {
      allergies: [
        ...new Set([...(prior?.userConstraints?.allergies ?? []), ...(args.allergies ?? [])]),
      ],
      avoidItems: [
        ...new Set([...(prior?.userConstraints?.avoidItems ?? []), ...(args.avoidItems ?? [])]),
      ],
    };
    const allergies = [...userConstraints.allergies],
      avoidItems = [...userConstraints.avoidItems];
    // Explicit structured facts only. Free-form facts remain visible context, not inferred allergies.
    for (const p of prefs) {
      const restriction = foodRestrictions(p.text);
      allergies.push(...restriction.allergies);
      avoidItems.push(...restriction.avoidItems);
    }
    const all = [...new Set(allergies)],
      avoid = [...new Set(avoidItems)];
    if (all.length > 16 || avoid.length > 16 || [...all, ...avoid].some((x) => x.length > 80))
      throw new ToolExecutionError(
        "MEAL_CONSTRAINT_LIMIT",
        "饮食限制超过服务可传递的范围，请先整理限制；没有丢弃过敏原后继续查询。",
      );
    return {
      peopleCount: args.peopleCount ?? prior?.peopleCount ?? 1,
      allergies: all,
      avoidItems: avoid,
      sources: ["current_request", ...prefs.map((p) => p.source)],
      userConstraints,
      preferences: [
        ...new Set([
          ...[options.context().input, ...prefs.map((p) => p.text)].flatMap(mealPreferences),
          ...(args.cookingPreferences ?? []).map((p) => (p === "soft" ? "软烂易咀嚼" : "清淡")),
        ]),
      ],
    };
  };
  const tools: RegisteredTool[] = [];
  if (entry("howtocook", "mcp_howtocook_getRecipeById"))
    tools.push(
      defineTool({
        name: "findRecipes",
        description:
          "查询单道菜或浏览分类。一天/一日三餐/一周菜单使用planMeals统一查询，不逐道试菜名。no_match表示没找到，不重复相同查询；保留过敏原、忌口和真实来源。",
        parameters: Type.Object(
          {
            query: short,
            category: Type.Optional(short),
            allergies: Type.Optional(words),
            avoidItems: Type.Optional(words),
          },
          { additionalProperties: false },
        ),
        async execute(args, { signal }) {
          if (requestedMealPeriod(options.context().input) === "day")
            return {
              status: "use_menu_planner",
              tool: "planMeals",
              period: "day",
              message:
                "用户需要一天三餐，请调用一次planMeals(period=day)生成统一菜单，不逐道或按分类搜索。",
            };
          const c = await constraints(args);
          const remote = args.category
            ? "mcp_howtocook_getRecipesByCategory"
            : "mcp_howtocook_getRecipeById";
          const r = await recipeRead(
            remote,
            args.category ? { category: args.category } : { query: args.query },
            signal,
          );
          let found;
          try {
            found = projectRecipes(json(r.text), r.tool, c);
          } catch (error) {
            if (!(error instanceof Error) || error.message !== "RECIPE_NOT_FOUND") throw error;
            return {
              status: "no_match",
              query: args.query,
              message: "未找到该菜谱，请说明无匹配，不重复此查询。",
            };
          }
          return publish(found);
        },
      }),
    );
  if (entry("howtocook", "mcp_howtocook_recommendMeals"))
    tools.push(
      defineTool({
        name: "planMeals",
        description:
          "统一生成一天(period=day)或一周(period=week)的三餐、购物清单和做法卡。一天默认按1人，最多核实6道菜、两路并行，只发布一张菜单卡；可提供dayMeals三个餐次各1-2个标准菜名，不提供则采用有限的常见菜名查询。软烂、清淡要求由宿主保留。不要用findRecipes反复试菜名。周菜单需真实peopleCount；过敏原/忌口如实传递，不自动保存、不声称营养治疗或过敏安全。",
        parameters: Type.Object(
          {
            peopleCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
            allergies: Type.Optional(words),
            avoidItems: Type.Optional(words),
            period: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("week")])),
            cookingPreferences: Type.Optional(
              Type.Array(Type.Union([Type.Literal("soft"), Type.Literal("light")]), {
                maxItems: 2,
                uniqueItems: true,
              }),
            ),
            dayMeals: Type.Optional(
              Type.Object(
                {
                  breakfast: Type.Array(short, { minItems: 1, maxItems: 2, uniqueItems: true }),
                  lunch: Type.Array(short, { minItems: 1, maxItems: 2, uniqueItems: true }),
                  dinner: Type.Array(short, { minItems: 1, maxItems: 2, uniqueItems: true }),
                },
                { additionalProperties: false },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        async execute(args, { signal }) {
          const period = requestedMealPeriod(options.context().input) ?? args.period ?? "week";
          if (period === "week" && args.peopleCount === undefined)
            throw new ToolExecutionError(
              "MEAL_PEOPLE_REQUIRED",
              "一周菜单请先确认用餐人数。一天三餐可以明确按默认1人准备。",
            );
          const c = await constraints(args);
          if (period === "day") {
            // Avoid inheriting an unrelated earlier party size for an unspecified single-user day.
            c.peopleCount = args.peopleCount ?? 1;
            const menu = await buildDayMenu({
              constraints: c,
              queries: args.dayMeals,
              signal,
              lookup: async (query) => {
                const r = await recipeRead("mcp_howtocook_getRecipeById", { query }, signal);
                return projectRecipes(json(r.text), r.tool, c).recipes;
              },
            }).catch((error: unknown) => {
              if (error instanceof Error && error.message === "DAY_MENU_NOT_FOUND")
                throw new ToolExecutionError(
                  "DAY_MENU_NOT_FOUND",
                  "本轮有限查询未找到可核实的三餐，不生成空菜单，也不继续换词搜索。请告知用户来源不足，可补充准确菜名后再查。",
                );
              throw error;
            });
            return publish(menu);
          }
          const r = await recipeRead(
            "mcp_howtocook_recommendMeals",
            { peopleCount: c.peopleCount, allergies: c.allergies, avoidItems: c.avoidItems },
            signal,
          );
          return publish(projectMenu(json(r.text), r.tool, c));
        },
      }),
    );
  if (entry("howtocook", "mcp_howtocook_getRecipeById"))
    tools.push(
      defineTool({
        name: "replaceMeal",
        description:
          "替换已有菜单的某天某一餐，resultId/day/meal使用实际菜单值，recipeQuery为想换的菜名；保留当前忌口并用真实菜谱详情校验，重算购物清单，不自动保存。",
        parameters: Type.Object(
          {
            resultId: short,
            day: short,
            meal: Type.Union([
              Type.Literal("breakfast"),
              Type.Literal("lunch"),
              Type.Literal("dinner"),
            ]),
            recipeQuery: short,
          },
          { additionalProperties: false },
        ),
        async execute(args, { signal }) {
          const previous = await options.results.get(args.resultId);
          if (previous.data.kind !== "menu")
            throw new ToolExecutionError("MENU_NOT_FOUND", "请先选择真实菜单。");
          const menu = structuredClone(previous.data),
            day = menu.days.find((x) => x.day === args.day),
            meal = day?.meals.find((x) => x.meal === args.meal);
          if (!meal)
            throw new ToolExecutionError("MENU_MEAL_NOT_FOUND", "菜单中没有这一天或这一餐。");
          const c = await constraints({
            peopleCount: menu.constraints.peopleCount,
            allergies: menu.constraints.userConstraints?.allergies ?? [],
            avoidItems: menu.constraints.userConstraints?.avoidItems ?? [],
          });
          const r = await recipeRead(
              "mcp_howtocook_getRecipeById",
              { query: args.recipeQuery },
              signal,
            ),
            found = projectRecipes(json(r.text), r.tool, c);
          if (
            found.recipes.length !== 1 ||
            !found.recipes[0]!.ingredients.length ||
            !found.recipes[0]!.steps.length
          )
            throw new ToolExecutionError(
              "REPLACEMENT_NEEDS_REVIEW",
              "未找到唯一且做法完整的匹配菜谱，请换个更明确的菜名；原菜单未改变。",
            );
          meal.recipes = [found.recipes[0]!];
          menu.constraints = c;
          const recipes = menu.days.flatMap((x) => x.meals.flatMap((m) => m.recipes));
          if (
            recipes.some((r) =>
              [...c.allergies, ...c.avoidItems].some((x) =>
                r.ingredients.some((i) => i.name.includes(x)),
              ),
            )
          )
            throw new ToolExecutionError(
              "MENU_CONSTRAINT_CONFLICT",
              "当前限制与其他菜品冲突，请按新限制重新生成菜单。",
            );
          menu.shoppingList = [
            ...new Set(
              recipes.flatMap((r) =>
                r.ingredients.map((i) => i.name + (i.quantity ? ` ${i.quantity}` : "")),
              ),
            ),
          ];
          menu.missing = [...new Set([...menu.missing, "shopping_quantities_not_aggregated"])];
          return publish(menu);
        },
      }),
    );
  if (entry("amap", "maps_geo") || entry("amap", "maps_text_search"))
    tools.push(
      createRouteTool({
        has: (name) => Boolean(entry("amap", name)),
        call: (name, args, signal) => call("amap", name, args, signal),
        results: options.results,
        publish,
        context: options.context,
      }),
    );
  for (const [remote, name] of [
    ["usda_search_foods", "searchNutrition"],
    ["usda_get_food", "getNutrition"],
    ["usda_compare_foods", "compareNutrition"],
  ] as const) {
    const e = entry("usda", remote);
    if (e)
      tools.push(
        defineTool({
          name,
          description: e.description,
          parameters: e.parameters,
          async execute(args, { signal }) {
            const r = await call("usda", remote, args as Record<string, unknown>, signal);
            return publish(projectNutrition(r.text, r.tool));
          },
        }),
      );
  }
  tools.push(
    createTaskFormTool(publish),
    defineTool({
      name: "readBusinessResult",
      description:
        "按真实resultId或toolresult引用读取当前会话已有结果，不重新请求MCP；section=summary摘要/detail完整详情。历史结果不代表实时数据，不能授权写入。",
      parameters: Type.Object(
        { resultId: short, section: Type.Union([Type.Literal("summary"), Type.Literal("detail")]) },
        { additionalProperties: false },
      ),
      async execute(args) {
        if (args.resultId.startsWith("toolresult:")) {
          try {
            if (!options.readConversationResult) throw new Error("unavailable");
            return options.readConversationResult(args.resultId);
          } catch {
            throw new ToolExecutionError(
              "CONVERSATION_RESULT_UNAVAILABLE",
              "这份工具结果已不在当前会话缓存中，需要重新查询；没有伪造旧结果。",
            );
          }
        }
        const r = await options.results.get(args.resultId);
        return {
          resultId: r.id,
          ...record(
            args.section === "summary" ? resultSummary(r.data) : modelBusinessDetail(r.data),
          ),
        };
      },
    }),
  );
  return tools;
}
