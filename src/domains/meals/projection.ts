import type {
  MealConstraints,
  Recipe,
  RecipeResult,
  MenuResult,
  NutritionResult,
} from "./types.ts";

export function record(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
export function bounded(v: unknown, max = 500): string | null {
  return typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null;
}
function list(v: unknown, max = 100): unknown[] {
  return Array.isArray(v) ? v.slice(0, max) : [];
}
function ingredient(v: unknown): { name: string; quantity: string | null } | null {
  if (typeof v === "string") return bounded(v) ? { name: v, quantity: null } : null;
  const r = record(v),
    name = bounded(r.name);
  if (!name) return null;
  const q = r.text_quantity ?? r.quantity ?? r.amount;
  return {
    name,
    quantity: bounded(
      typeof q === "number" ? `${q}${typeof r.unit === "string" ? r.unit : ""}` : q,
    ),
  };
}
function recipe(v: unknown, tool: string, constraints: MealConstraints): Recipe | null {
  const r = record(v),
    name = bounded(r.name ?? r.title, 200);
  if (!name) return null;
  const ingredients = list(r.ingredients)
    .map(ingredient)
    .filter((x) => x !== null);
  const steps = list(r.steps)
    .map((v) =>
      bounded(typeof v === "string" ? v : (record(v).description ?? record(v).text), 3000),
    )
    .filter((x) => x !== null);
  const id = bounded(r.id, 200),
    servings = bounded(typeof r.servings === "number" ? String(r.servings) : r.servings, 100);
  const missing = [
    ...(!id ? ["recipe_id"] : []),
    ...(!servings ? ["servings"] : []),
    ...(!ingredients.length ? ["ingredients"] : []),
    ...(!steps.length ? ["steps"] : []),
    "nutrition_not_provided",
    "allergen_safety_not_verified",
  ];
  if (
    (Array.isArray(r.steps) && r.steps.length > steps.length) ||
    (Array.isArray(r.ingredients) && r.ingredients.length > ingredients.length)
  )
    missing.push("detail_incomplete");
  const conflict = [...constraints.allergies, ...constraints.avoidItems].some((x) =>
    ingredients.some((i) => i.name.includes(x)),
  );
  return {
    id,
    name,
    source: { provider: "HowToCook", tool, id },
    servings,
    ingredients,
    steps,
    missing,
    restrictionStatus: conflict ? "conflict" : "needs_review",
  };
}
export function projectRecipes(
  value: unknown,
  tool: string,
  constraints: MealConstraints,
): RecipeResult {
  const r = record(value);
  if (r.error) throw new Error("RECIPE_NOT_FOUND");
  const candidates = Array.isArray(value)
    ? value
    : Array.isArray(r.recipes)
      ? r.recipes
      : Array.isArray(r.dishes)
        ? r.dishes
        : [value];
  const recipes = candidates
    .slice(0, 12)
    .map((v) => recipe(v, tool, constraints))
    .filter((x): x is Recipe => x !== null && x.restrictionStatus !== "conflict");
  return {
    kind: "recipes",
    title: "菜谱与做法",
    recipes,
    constraints,
    missing: [
      ...(recipes.length ? [] : ["no_verified_match"]),
      ...(candidates.length > 12 ? ["more_candidates_available"] : []),
    ],
  };
}
export function projectMenu(
  value: unknown,
  tool: string,
  constraints: MealConstraints,
): MenuResult {
  const r = record(value);
  if (r.error) throw new Error("MENU_NOT_FOUND");
  const all = [...list(r.weekdays, 7), ...list(r.weekend, 7), ...list(r.days, 7)];
  const days = all.slice(0, 7).map((v) => {
    const d = record(v);
    return {
      day: bounded(d.day, 40) ?? "未提供日期",
      meals: ["breakfast", "lunch", "dinner"].map((meal) => ({
        meal,
        recipes: list(d[meal], 6)
          .map((v) => recipe(v, tool, constraints))
          .filter((x): x is Recipe => x !== null && x.restrictionStatus !== "conflict"),
      })),
    };
  });
  const grocery = record(r.groceryList),
    plan = record(grocery.shoppingPlan);
  const shoppingList = [
    ...list(grocery.ingredients, 100)
      .map(ingredient)
      .filter((x) => x !== null)
      .map((x) => [x.name, x.quantity].filter(Boolean).join(" ")),
    ...Object.values(plan).flatMap((v) =>
      list(v)
        .map((v) => bounded(v))
        .filter((x) => x !== null),
    ),
  ];
  if (!days.length) throw new Error("MENU_FORMAT_UNSUPPORTED");
  const safeShopping = [...new Set(shoppingList)].filter(
    (x) => ![...constraints.allergies, ...constraints.avoidItems].some((item) => x.includes(item)),
  );
  return {
    kind: "menu",
    title: "一周菜单与购物清单",
    days,
    shoppingList: safeShopping.slice(0, 100),
    constraints,
    missing: [
      "servings_and_allergens_need_review",
      ...(days.some((d) => d.meals.some((m) => !m.recipes.length))
        ? ["some_meals_missing_or_excluded"]
        : []),
      ...(safeShopping.length < shoppingList.length
        ? ["shopping_items_excluded_or_deduplicated"]
        : []),
      ...(!shoppingList.length ? ["shopping_list_not_provided"] : []),
    ],
  };
}

/** Parse the approved USDA Markdown format; keep absent numbers as null, never zero. */
export function projectNutrition(text: string, tool: string): NutritionResult {
  const foods: NutritionResult["foods"] = [],
    values: NutritionResult["values"] = [];
  for (const match of text.matchAll(/- \*\*(.+?)\*\* \(FDC ID: (\d+), type: ([^)]+)\)/gu))
    foods.push({ name: match[1]!, fdcId: Number(match[2]), dataType: match[3]! });
  if (!foods.length) {
    const chunks = text.split(/^#{2,3} /mu).slice(1);
    for (const chunk of chunks.slice(0, 10)) {
      const id = /\*\*FDC ID:\*\*\s*(\d+)/u.exec(chunk);
      if (id)
        foods.push({
          name: chunk.split("\n")[0]!.trim(),
          fdcId: Number(id[1]),
          dataType: /\*\*Type:\*\*\s*([^\n|]+)/u.exec(chunk)?.[1]?.trim() ?? null,
        });
    }
  }
  const basis =
    /\*\*Basis:\*\*\s*([^\n]+)/u.exec(text)?.[1]?.trim() ??
    (text.includes("per 100g") ? "per 100g" : null);
  for (const line of text.split("\n")) {
    if (line.startsWith("|")) {
      const cells = line
        .split("|")
        .slice(1, -1)
        .map((x) => x.trim());
      if (!cells[0]?.includes("[ID:")) continue;
      const unit = /\(([^)]+)\)/u.exec(cells[0]);
      values.push({
        nutrient: cells[0],
        unit: unit?.[1] ?? null,
        values: cells.slice(1).map((x) => (!x || /^[—–-]$/u.test(x) ? null : x)),
      });
    } else {
      const m = /- \*\*(.+?)\*\* \(ID:[^)]+\):\s*([\d.]+)\s*(\S+)/u.exec(line);
      if (m) values.push({ nutrient: m[1]!, unit: m[3]!, values: [m[2]!] });
    }
  }
  return {
    kind: "nutrition",
    title: "食材营养参考",
    source: { provider: "USDA", tool, id: null },
    basis,
    foods: foods.slice(0, 10),
    values: values.slice(0, 30),
    missing: [
      ...(!basis ? ["weight_basis"] : []),
      ...(!foods.length ? ["food_identity"] : []),
      ...(!values.length ? ["nutrient_values"] : []),
      ...(values.some((v) => v.values.some((x) => x === null)) ? ["missing_is_not_zero"] : []),
    ],
  };
}
