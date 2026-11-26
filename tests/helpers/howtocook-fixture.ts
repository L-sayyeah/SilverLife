import type { McpRemoteTool } from "../../src/mcp/types.ts";

// 按上游 0.2.2 的工具定义整理的 Schema，业务数据为合成示例，未访问真实服务。
// https://github.com/worryzyy/HowToCook-mcp/tree/master/src/tools
function schema(properties: Record<string, unknown>, required: string[] = []) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
    $schema: "http://json-schema.org/draft-07/schema#",
  };
}
const peopleCount = { type: "integer", minimum: 1, maximum: 10 };

export const howtocookRemoteTools: readonly McpRemoteTool[] = [
  {
    name: "mcp_howtocook_getAllRecipes",
    inputSchema: schema({ no_param: { type: "string" } }),
  },
  {
    name: "mcp_howtocook_getRecipesByCategory",
    inputSchema: schema(
      {
        category: {
          type: "string",
          enum: [
            "水产",
            "早餐",
            "调料",
            "甜品",
            "饮品",
            "荤菜",
            "半成品加工",
            "汤",
            "主食",
            "素菜",
          ],
        },
      },
      ["category"],
    ),
  },
  {
    name: "mcp_howtocook_getRecipeById",
    inputSchema: schema({ query: { type: "string" } }, ["query"]),
  },
  {
    name: "mcp_howtocook_whatToEat",
    inputSchema: schema({ peopleCount }, ["peopleCount"]),
  },
  {
    name: "mcp_howtocook_recommendMeals",
    inputSchema: schema(
      {
        peopleCount,
        allergies: { type: "array", items: { type: "string" } },
        avoidItems: { type: "array", items: { type: "string" } },
      },
      ["peopleCount"],
    ),
  },
];

export const howtocookRecipe = {
  id: "synthetic-tomato-egg",
  name: "西红柿炒鸡蛋的做法",
  description: "合成测试菜谱，不是真实服务返回",
  ingredients: [{ name: "鸡蛋" }, { name: "番茄" }],
  steps: [{ step: 1, description: "合成测试步骤" }],
};
export const howtocookDinner = { peopleCount: 2, dishes: [howtocookRecipe] };
const day = (name: string) => ({
  day: name,
  breakfast: [howtocookRecipe],
  lunch: [howtocookRecipe],
  dinner: [howtocookRecipe],
});
export const howtocookWeek = {
  weekdays: ["周一", "周二", "周三", "周四", "周五"].map(day),
  weekend: ["周六", "周日"].map(day),
  groceryList: {
    ingredients: [{ name: "鸡蛋" }, { name: "番茄" }],
    shoppingPlan: { fresh: ["鸡蛋", "番茄"], pantry: [], spices: [], others: [] },
  },
};

// 模拟周计划中多道菜和较长的食材清单；带缩进的文本超过旧的 64k 上限。
const detailedDish = {
  ...howtocookRecipe,
  ingredients: Array.from({ length: 12 }, (_, index) => ({
    name: `synthetic-${index}`,
    text_quantity: '  preserve  spaces\nline2\\path "quote"  ',
  })),
};
const detailedDay = (day: (typeof howtocookWeek.weekdays)[number]) => ({
  ...day,
  breakfast: [detailedDish],
  lunch: [detailedDish, detailedDish],
  dinner: [detailedDish, detailedDish],
});
export const howtocookLargeWeek = {
  ...howtocookWeek,
  weekdays: howtocookWeek.weekdays.map(detailedDay),
  weekend: howtocookWeek.weekend.map(detailedDay),
};

// 同时超过旧 MCP 最终文本、Executor 序列化和 Run 累计额度的合成结果。
const longerDish = (dish: typeof detailedDish) => ({
  ...dish,
  ingredients: dish.ingredients.map((item) => ({
    ...item,
    text_quantity: item.text_quantity.repeat(12),
  })),
});
const longerDay = (day: ReturnType<typeof detailedDay>) => ({
  ...day,
  breakfast: day.breakfast.map(longerDish),
  lunch: day.lunch.map(longerDish),
  dinner: day.dinner.map(longerDish),
});
export const howtocookBigWeek = {
  ...howtocookLargeWeek,
  weekdays: howtocookLargeWeek.weekdays.map(longerDay),
  weekend: howtocookLargeWeek.weekend.map(longerDay),
};
