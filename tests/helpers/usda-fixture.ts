import type { McpRemoteTool } from "../../src/mcp/types.ts";

// 约束对照 2026-10-20 公共服务 tools/list；省略不参与本地校验的远端描述。
// https://github.com/cyanheads/usda-mcp-server/tree/main/src/mcp-server/tools/definitions
function schema(properties: Record<string, unknown>, required: string[] = []) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
    $schema: "https://json-schema.org/draft/2020-12/schema",
  };
}
const id = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const nutrients = { type: "array", items: id };
export const usdaRemoteTools: readonly McpRemoteTool[] = [
  {
    name: "usda_search_foods",
    inputSchema: schema(
      {
        query: { type: "string", minLength: 1 },
        dataType: {
          type: "array",
          items: { type: "string", enum: ["SR Legacy", "Foundation", "Survey (FNDDS)", "Branded"] },
        },
        brandOwner: { type: "string" },
        foodCategory: { type: "string" },
        pageSize: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        pageNumber: { ...id, default: 1 },
      },
      ["query"],
    ),
  },
  {
    name: "usda_get_food",
    inputSchema: schema(
      {
        fdcId: id,
        nutrients,
        quantity: { type: "number", exclusiveMinimum: 0 },
        unit: { type: "string", enum: ["g", "oz", "lb", "kg", "serving"] },
      },
      ["fdcId"],
    ),
  },
  {
    name: "usda_compare_foods",
    inputSchema: schema(
      {
        fdcIds: { type: "array", items: id, minItems: 2, maxItems: 5 },
        nutrients,
        quantity: { type: "number", exclusiveMinimum: 0, default: 100 },
        unit: { type: "string", enum: ["g", "oz", "lb", "kg"], default: "g" },
      },
      ["fdcIds"],
    ),
  },
  {
    name: "usda_get_foods",
    inputSchema: schema(
      { fdcIds: { type: "array", items: id, minItems: 2, maxItems: 20 }, nutrients },
      ["fdcIds"],
    ),
  },
  {
    name: "usda_list_nutrients",
    inputSchema: schema({
      category: {
        type: "string",
        enum: ["macronutrients", "vitamins", "minerals", "lipids", "amino_acids", "other"],
      },
    }),
  },
];

// 以下 Markdown、ID 和数值为合成测试数据，不是 USDA 实时营养测量值。
export const usdaSearchText = (fdcId: number) => `**1 total hits** — page 1 of 1

### Synthetic food ${fdcId}, raw
**FDC ID:** ${fdcId} | **Type:** SR Legacy
**Nutrients (per 100g):** Protein (ID:1003): 1G | Energy (ID:1008): 50KCAL`;

export const usdaDetailText = `## Synthetic food 101, raw
**FDC ID:** 101 | **Type:** SR Legacy
**Basis:** 200 g (200.0g)

### Nutrients
- **Protein** (ID: 1003, SR#: 203): 2 g
- **Energy** (ID: 1008, SR#: 208): 100 kcal`;

export const usdaComparisonText = `**Basis:** 100 g (100.0g)

| Nutrient | Synthetic food 101, raw | Synthetic food 102, raw |
| --- | --- | --- |
| Protein (g) [ID:1003] | 1 | 2 |
| Energy (kcal) [ID:1008] | 50 | 60 |

**Compared foods:**
- **Synthetic food 101, raw** (FDC ID: 101, type: SR Legacy)
- **Synthetic food 102, raw** (FDC ID: 102, type: SR Legacy)`;
