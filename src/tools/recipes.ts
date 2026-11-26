import Type from "typebox";
import { defineTool } from "./registry.ts";

// 本地演示菜谱，不代表实时或专业营养数据
const recipes = [
  {
    id: "recipe_001",
    name: "番茄炒蛋",
    ingredients: ["番茄", "鸡蛋"],
    minutes: 15,
    source: "local_demo",
  },
  {
    id: "recipe_002",
    name: "番茄豆腐汤",
    ingredients: ["番茄", "豆腐"],
    minutes: 20,
    source: "local_demo",
  },
  {
    id: "recipe_003",
    name: "清炒菠菜",
    ingredients: ["菠菜", "蒜"],
    minutes: 10,
    source: "local_demo",
  },
];

const SearchRecipesSchema = Type.Object(
  {
    ingredients: Type.Array(
      Type.String({
        minLength: 1,
        description: "食材名称",
      }),
      {
        minItems: 1,
        maxItems: 10,
      },
    ),
  },
  {
    additionalProperties: false,
  },
);

export const searchRecipesTool = defineTool({
  name: "searchRecipes",

  description: "根据用户已有食材，搜索本地演示菜谱",

  parameters: SearchRecipesSchema,

  execute: async ({ ingredients }) => {
    const matched = recipes.filter((recipe) =>
      ingredients.every((ingredient) => recipe.ingredients.includes(ingredient)),
    );

    return {
      recipes: matched,
      total: matched.length,
    };
  },
});
