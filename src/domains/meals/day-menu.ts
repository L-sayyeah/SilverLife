import type { MealConstraints, MenuResult, Recipe } from "./types.ts";

export function requestedMealPeriod(input: string): "day" | "week" | undefined {
  const text = input.replace(
    /(?:不要|不用|不需要)(?:安排|规划|制定)?(?:一周|七天|7天|一天|一日)(?:的)?(?:菜单|菜谱)?/gu,
    "",
  );
  if (/一周|七天|7天|周菜单/u.test(text)) return "week";
  if (/早餐|早饭|午餐|午饭|晚餐|晚饭/u.test(text) && !/一天|一日|一整天|三餐|早中晚/u.test(text))
    return undefined;
  if (
    /(?:一天|一日|一整天|今天|明天).{0,12}(?:菜谱|食谱|菜单|三餐)|(?:菜谱|食谱|菜单).{0,8}(?:一天|一日)|早中晚|一日三餐/u.test(
      text,
    )
  )
    return "day";
  return undefined;
}

/** Cooking preferences, separate from allergies. No diagnosis or profile writes. */
export function mealPreferences(input: string): string[] {
  input = input.replace(/(?:不要|不用|不想|不需要)(?:太)?(?:清淡|软烂|软一点|软一些)/gu, "");
  return [
    ...(/牙口不好|牙齿不好|咬不动|嚼不动|软烂|软一点|软一些|易咀嚼/u.test(input)
      ? ["软烂易咀嚼"]
      : []),
    ...(/清淡|少油|少盐/u.test(input) ? ["清淡"] : []),
  ];
}
export type DayMealQueries = Record<"breakfast" | "lunch" | "dinner", string[]>;
export function defaultDayQueries(preferences: readonly string[]): DayMealQueries {
  // These are search seeds, not claimed recipe data. Every dish must be verified upstream.
  return {
    breakfast: [preferences.includes("软烂易咀嚼") ? "小米粥" : "牛奶燕麦"],
    lunch: ["西红柿炒鸡蛋", "清蒸南瓜"],
    dinner: ["小米粥", "清蒸鲈鱼"],
  };
}
export async function buildDayMenu(options: {
  constraints: MealConstraints;
  queries?: DayMealQueries;
  lookup: (query: string) => Promise<Recipe[]>;
  signal?: AbortSignal;
}): Promise<MenuResult> {
  const queries = options.queries ?? defaultDayQueries(options.constraints.preferences ?? []);
  const unique = [
    ...new Set(
      Object.values(queries)
        .flat()
        .map((q) => q.trim()),
    ),
  ];
  if (unique.length > 6) throw new Error("DAY_MENU_QUERY_LIMIT");
  const found = new Map<string, Recipe>(),
    unavailable = new Set<string>();
  let cursor = 0;
  const normalize = (s: string) => s.replace(/的做法$/u, "").replace(/\s/gu, "");
  const worker = async () => {
    while (cursor < unique.length) {
      options.signal?.throwIfAborted();
      const query = unique[cursor++]!;
      try {
        const recipes = await options.lookup(query);
        const exact = recipes.filter(
          (r) => normalize(r.name) === normalize(query) || r.id === query,
        );
        const chosen = exact.length === 1 ? exact[0] : undefined;
        if (
          chosen?.ingredients.length &&
          chosen.steps.length &&
          !chosen.missing.includes("detail_incomplete")
        )
          found.set(query, chosen);
        else unavailable.add(query);
      } catch {
        options.signal?.throwIfAborted();
        unavailable.add(query);
      }
    }
  };
  // Two independent reads at a time. No retries; all work settles before publishing.
  const settled = await Promise.allSettled([worker(), worker()]);
  for (const result of settled) if (result.status === "rejected") throw result.reason;
  options.signal?.throwIfAborted();
  const meals = (["breakfast", "lunch", "dinner"] as const).map((meal) => ({
    meal,
    recipes: queries[meal].map((q) => found.get(q.trim())).filter((r): r is Recipe => !!r),
  }));
  if (!meals.some((m) => m.recipes.length)) throw new Error("DAY_MENU_NOT_FOUND");
  const ingredients = meals.flatMap((m) => m.recipes.flatMap((r) => r.ingredients));
  return {
    kind: "menu",
    period: "day",
    title: "一日三餐与购物清单",
    days: [{ day: "一天", meals }],
    shoppingList: [
      ...new Set(ingredients.map((i) => i.name + (i.quantity ? ` ${i.quantity}` : ""))),
    ],
    constraints: options.constraints,
    ...(unavailable.size ? { unavailableRecipes: unique.filter((q) => unavailable.has(q)) } : {}),
    missing: [
      "servings_and_allergens_need_review",
      ...(unavailable.size ? ["some_meals_missing_or_excluded"] : []),
      ...(options.constraints.preferences?.length ? ["cooking_preferences_need_review"] : []),
    ],
  };
}
