import { attachMcpToHarness } from "../../src/mcp/harness.ts";
import type { ToolRegistry } from "../../src/tools/registry.ts";
import { howtocookRemoteTools, howtocookRecipe, howtocookWeek } from "./howtocook-fixture.ts";
import { amapRemoteTools } from "./amap-catalog.ts";
import { usdaRemoteTools, usdaComparisonText } from "./usda-fixture.ts";
import type { McpRemoteTool, McpServerConfig } from "../../src/mcp/types.ts";

export const planningRouteFixture = {
  route: {
    paths: [
      {
        distance: "1200",
        duration: "1000",
        steps: [{ instruction: "沿合成测试道路步行至入口", polyline: "116,39;".repeat(16000) }],
      },
    ],
  },
};
export function planningFixture(
  options: {
    recipe?: typeof howtocookRecipe;
    recipeForQuery?: (query: string) => unknown;
    route?: unknown;
    includeAround?: boolean;
    includeWeather?: boolean;
    places?: Record<string, { location: string; city: string }>;
  } = {},
) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const catalogs: Record<string, readonly McpRemoteTool[]> = {
    howtocook: howtocookRemoteTools,
    amap: amapRemoteTools.filter((t) =>
      [
        "maps_geo",
        "maps_text_search",
        "maps_search_detail",
        "maps_direction_walking",
        "maps_direction_driving",
        "maps_direction_transit_integrated",
        ...(options.includeAround ? ["maps_around_search"] : []),
        ...(options.includeWeather ? ["maps_weather"] : []),
      ].includes(t.name),
    ),
    usda: usdaRemoteTools.slice(0, 3),
  };
  const servers: McpServerConfig[] = Object.entries(catalogs).map(([id, tools]) => ({
    id,
    transport: { kind: "stdio", command: "synthetic", args: [] },
    compactJsonText: id === "howtocook",
    ...(id === "amap" ? { textProjection: "amap-route-v1" as const } : {}),
    maxTextChars: 256000,
    tools: tools.map((t) => ({
      remoteName: t.name,
      description: `Synthetic ${t.name}`,
      effect: "read",
    })),
  }));
  return {
    calls,
    setup: (registry: ToolRegistry) =>
      attachMcpToHarness({
        registry,
        servers,
        connector: async (c) => ({
          listTools: async () => catalogs[c.id]!,
          close: async () => {},
          callTool: async (name, args) => {
            calls.push({ name, args: structuredClone(args) });
            let data: unknown =
              name === "mcp_howtocook_recommendMeals"
                ? howtocookWeek
                : (options.recipe ?? howtocookRecipe);
            if (name === "mcp_howtocook_getRecipeById" && options.recipeForQuery)
              data = options.recipeForQuery(String(args.query));
            if (name === "maps_geo")
              data = {
                geocodes:
                  args.address === "重名公园"
                    ? [
                        { name: "公园东门", location: "116.1,39.1" },
                        { name: "公园西门", location: "116.2,39.2" },
                      ]
                    : [
                        {
                          name: String(args.address),
                          location: args.address === "起点" ? "116.3,39.3" : "116.4,39.4",
                        },
                      ],
              };
            if (name === "maps_around_search")
              data = {
                pois: [
                  {
                    id: "synthetic-restaurant",
                    name: "合成测试餐厅",
                    address: "合成地址",
                    distance: "300",
                  },
                ],
              };
            if (name === "maps_weather")
              data = {
                city: "北京市",
                forecasts: [
                  { date: "2026-10-25", daytemp: "21", nighttemp: "9", dayweather: "合成晴天" },
                ],
              };
            if (name.startsWith("maps_direction")) data = options.route ?? planningRouteFixture;
            if (name === "maps_text_search") {
              const query = String(args.keywords);
              data = {
                pois:
                  query === "重名公园"
                    ? [
                        { id: "park-east", name: "公园东门", address: "合成东路1号" },
                        { id: "park-west", name: "公园西门", address: "合成西路1号" },
                      ]
                    : query === "西安交通大学"
                      ? [
                          {
                            id: "xjtu-xingqing",
                            name: "西安交通大学兴庆校区",
                            address: "合成兴庆路1号",
                          },
                          {
                            id: "xjtu-yanta",
                            name: "西安交通大学雁塔校区",
                            address: "合成雁塔路2号",
                          },
                        ]
                      : [{ id: `poi-${query}`, name: query, address: "合成地址" }],
              };
            }
            if (name === "maps_search_detail") {
              const id = String(args.id),
                name =
                  id === "xjtu-xingqing"
                    ? "西安交通大学兴庆校区"
                    : id === "xjtu-yanta"
                      ? "西安交通大学雁塔校区"
                      : id.replace(/^poi-/u, "");
              data = {
                id,
                name,
                address: "合成地址",
                city: name.includes("西安") ? "西安市" : "北京市",
                location:
                  id === "xjtu-xingqing"
                    ? "108.98,34.24"
                    : name === "西安北站"
                      ? "108.94,34.37"
                      : name === "起点"
                        ? "116.3,39.3"
                        : "116.4,39.4",
                ...(options.places?.[name] ?? {}),
              };
            }
            if (name === "maps_direction_transit_integrated")
              data = {
                route: {
                  transits: [
                    {
                      distance: "12000",
                      duration: "1800",
                      walking_distance: "600",
                      segments: [
                        {
                          walking: { steps: [{ instruction: "从合成车站步行到地铁入口" }] },
                          bus: {
                            buslines: [
                              {
                                name: "合成地铁线路",
                                departure_stop: { name: "合成起点站" },
                                arrival_stop: { name: "合成终点站" },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  ],
                },
              };
            return {
              isError: false,
              content: [
                {
                  type: "text",
                  text: name.startsWith("usda_") ? usdaComparisonText : JSON.stringify(data),
                },
              ],
            };
          },
        }),
      }),
  };
}
