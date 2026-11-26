export interface Source {
  provider: "HowToCook" | "USDA" | "Amap";
  tool: string;
  id: string | null;
}
export interface Recipe {
  id: string | null;
  name: string;
  source: Source;
  servings: string | null;
  ingredients: { name: string; quantity: string | null }[];
  steps: string[];
  missing: string[];
  restrictionStatus: "needs_review" | "conflict";
}
export interface MealConstraints {
  peopleCount: number;
  allergies: string[];
  avoidItems: string[];
  sources: string[];
  userConstraints?: { allergies: string[]; avoidItems: string[] };
  preferences?: string[];
}
export interface RecipeResult {
  kind: "recipes";
  title: string;
  recipes: Recipe[];
  constraints: MealConstraints;
  missing: string[];
}
export interface MenuResult {
  kind: "menu";
  title: string;
  period?: "day" | "week";
  unavailableRecipes?: string[];
  days: { day: string; meals: { meal: string; recipes: Recipe[] }[] }[];
  shoppingList: string[];
  constraints: MealConstraints;
  missing: string[];
}
export interface NutritionResult {
  kind: "nutrition";
  title: string;
  source: Source;
  basis: string | null;
  foods: { name: string; fdcId: number; dataType: string | null }[];
  values: { nutrient: string; unit: string | null; values: (string | null)[] }[];
  missing: string[];
}
