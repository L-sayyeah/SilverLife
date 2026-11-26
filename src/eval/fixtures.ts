import Type from "typebox";
import type { AgentMessage, ModelResponse } from "../agent/types.ts";
import type { LLMProvider } from "../llm/provider.ts";
import { ToolRegistry, ToolExecutionError, defineTool } from "../tools/registry.ts";
import type { EvalCase } from "./types.ts";

export const CAPABILITIES: Record<string, string> = {
  maps_weather: "查询城市天气预报",
  maps_ip_location: "查询IP地址所在城市",
  maps_geo: "将地址地名解析为经纬度坐标",
  maps_text_search: "关键词搜索地点POI信息",
  maps_direction_walking: "根据坐标规划步行路线",
  maps_direction_bicycling: "根据坐标规划骑行路线",
  maps_direction_driving: "根据坐标规划驾车路线",
  maps_direction_transit_integrated: "根据坐标规划公交地铁路线",
  maps_around_search: "查询坐标附近医院商店等地点",
  createReminder: "创建提醒，需要用户批准",
};
export const TOOL_NAMES = Object.keys(CAPABILITIES);
export const canonicalName = (name: string) =>
  TOOL_NAMES.find(
    (candidate) => name === candidate || name.startsWith(`mcp_amap_${candidate.slice(0, 23)}_`),
  ) ?? name;

export function coordinates(value: unknown): string[] {
  const found: string[] = [];
  JSON.stringify(value, (key, item: unknown) => {
    if (key === "location" && typeof item === "string" && validCoordinate(item)) found.push(item);
    return item;
  });
  return found;
}
export function validCoordinate(value: unknown): value is string {
  if (typeof value !== "string" || !/^-?\d+(?:\.\d+)?,\s*-?\d+(?:\.\d+)?$/.test(value))
    return false;
  const [longitude, latitude] = value.split(",").map(Number);
  return Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90;
}
export function businessData(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    "source" in value &&
    value.source === "mcp" &&
    "text" in value &&
    typeof value.text === "string"
  ) {
    try {
      return JSON.parse(value.text);
    } catch {
      return null;
    }
  }
  return value;
}
export function businessValid(name: string, args: unknown, data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const object = data as Record<string, unknown>;
  if (object.status === "0" || object.status === 0 || object.error) return false;
  if (name === "maps_geo") return coordinates(data).length > 0;
  if (name === "maps_text_search" || name === "maps_around_search")
    return coordinates(data).length > 0;
  const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  const numeric = (value: unknown, nonnegative = false) =>
    (typeof value === "number" || text(value)) &&
    Number.isFinite(Number(value)) &&
    (!nonnegative || Number(value) >= 0);
  if (name === "maps_weather") {
    return (
      (Array.isArray(object.forecasts) &&
        object.forecasts.some(
          (value) =>
            value &&
            typeof value === "object" &&
            text(value.dayweather) &&
            text(value.date) &&
            numeric(value.daytemp),
        )) ||
      (Array.isArray(object.lives) &&
        object.lives.some(
          (value) =>
            value && typeof value === "object" && text(value.weather) && numeric(value.temperature),
        ))
    );
  }
  if (name === "maps_ip_location") return text(object.city) || text(object.adcode);
  if (name.startsWith("maps_direction_")) {
    const input = args as Record<string, unknown> | null;
    if (!input || !validCoordinate(input.origin) || !validCoordinate(input.destination))
      return false;
    const route =
      object.route && typeof object.route === "object"
        ? (object.route as Record<string, unknown>)
        : object;
    return [route.paths, route.transits, route.routes].some(
      (value) =>
        Array.isArray(value) &&
        value.some(
          (item) =>
            item &&
            typeof item === "object" &&
            numeric(item.distance, true) &&
            (numeric(item.duration ?? item.cost?.duration, true) ||
              (Array.isArray(item.steps) && item.steps.length > 0) ||
              (Array.isArray(item.segments) && item.segments.length > 0)),
        ),
    );
  }
  return name === "createReminder";
}

/** 明确为合成数据，所有业务调用仍由真实 ToolExecutor 执行。 */
export function registerFixtureTools(registry: ToolRegistry, current: () => EvalCase): void {
  const city = Type.String({ minLength: 1 });
  const schemas: Record<string, Type.TSchema> = {
    maps_weather: Type.Object({ city }),
    maps_ip_location: Type.Object({ ip: Type.String() }),
    maps_geo: Type.Object({ address: Type.String(), city: Type.Optional(city) }),
    maps_text_search: Type.Object({ keywords: Type.String(), city: Type.Optional(city) }),
    maps_around_search: Type.Object({ keywords: Type.String(), location: Type.String() }),
    createReminder: Type.Object({ time: Type.String(), text: Type.String() }),
  };
  for (const name of TOOL_NAMES) {
    const tool = defineTool({
      name,
      description: `${CAPABILITIES[name]}；评测用合成数据`,
      parameters:
        schemas[name] ??
        Type.Object({
          origin: Type.String(),
          destination: Type.String(),
          ...(name.includes("transit") ? { city, cityd: city } : {}),
        }),
      execute: (input) => {
        const args = input as Record<string, string>;
        if (name === "maps_weather" && current().scenario === "remote-error")
          throw new ToolExecutionError("MCP_REMOTE_TOOL_FAILED", "Synthetic remote error");
        if (name === "maps_weather" && current().scenario === "oversized")
          return "x".repeat(150_000);
        if (name === "maps_weather")
          return {
            city: args.city,
            forecasts: [{ date: "2099-01-01", dayweather: "合成晴天", daytemp: "20" }],
          };
        if (name === "maps_ip_location")
          return { city: "演示城市", adcode: "110000", source: "synthetic" };
        if (name === "maps_geo" || name === "maps_text_search" || name === "maps_around_search") {
          const label = args.address ?? args.keywords;
          const hash = [...label].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % 900;
          return {
            source: "synthetic",
            geocodes: [{ name: label, location: `116.${String(hash).padStart(3, "0")},39.900` }],
          };
        }
        if (name.startsWith("maps_direction_")) {
          if (!validCoordinate(args.origin) || !validCoordinate(args.destination))
            throw new ToolExecutionError("INVALID_COORDINATES", "Coordinates required");
          return {
            source: "synthetic",
            route: {
              paths: [{ distance: "1200", duration: "900" }],
              origin: args.origin,
              destination: args.destination,
            },
          };
        }
        return { created: true, source: "synthetic" };
      },
    });
    if (name === "maps_geo")
      tool.resultCache = { ttlMs: 300_000, shouldCache: (data) => coordinates(data).length > 0 };
    registry.register(tool);
  }
}

const phrases: Array<[string, RegExp]> = [
  ["maps_weather", /天气|气温|预报/u],
  ["maps_ip_location", /\bIP\b|IP地址/iu],
  ["maps_geo", /解析|经纬度|坐标|地址|位置/u],
  ["maps_text_search", /关键词|POI|地点搜索/u],
  ["maps_direction_walking", /步行|走路/u],
  ["maps_direction_bicycling", /骑行|自行车/u],
  ["maps_direction_driving", /驾车|开车/u],
  ["maps_direction_transit_integrated", /公交|地铁/u],
  ["maps_around_search", /附近|周边|医院/u],
  ["createReminder", /提醒/u],
];
export function fixtureVector(text: string): number[] {
  const card = /^工具名称：([^\n]+)/u.exec(text)?.[1];
  if (card) return TOOL_NAMES.map((name) => (name === canonicalName(card) ? 1 : 0.01));
  const values: number[] = phrases.map(([, pattern]) => (pattern.test(text) ? 1 : 0.01));
  if (/步行|骑行|驾车|公交|地铁|附近/u.test(text)) values[2] = Math.max(values[2], 0.6);
  return values;
}

export function fixtureReranker(): LLMProvider {
  return {
    generate: async (messages) => {
      const input = JSON.parse(messages.at(-1)!.content!);
      const vector = fixtureVector(input.task);
      const candidates = (input.candidates as Array<{ id: string; name: string }>)
        .map((candidate) => ({
          ...candidate,
          score: vector[TOOL_NAMES.indexOf(canonicalName(candidate.name))] ?? 0,
        }))
        .filter((candidate) => candidate.score > 0.1)
        .sort((a, b) => b.score - a.score);
      return {
        type: "final",
        content: JSON.stringify({
          selectedIds: candidates.slice(0, input.maximumSelections).map((item) => item.id),
        }),
      };
    },
  };
}

/** Scripted planner 用于检验执行链路，不读取 expected.json，不代表真实模型能力。 */
export function fixturePlanner(test: EvalCase): LLMProvider {
  let counter = 0;
  return {
    generate: async (messages, tools): Promise<ModelResponse> => {
      const lastUser = messages.map((item) => item.role).lastIndexOf("user");
      const turn = messages.filter((item) => item.role === "user").length - 1;
      const p = test.params;
      const geo = (address: string) => ({
        tool: "maps_geo",
        args: () => ({ address, city: p.city ?? "北京市" }),
      });
      const locate = (label: string): string => {
        for (const message of [...messages].reverse()) {
          if (message.role !== "tool" || canonicalName(message.name) !== "maps_geo") continue;
          const requested = messages
            .flatMap((item) => (item.role === "assistant" ? (item.toolCalls ?? []) : []))
            .find((call) => call.id === message.toolCallId);
          if (requested && JSON.parse(requested.argumentsJson).address === label) {
            const payload = JSON.parse(message.content);
            const location = coordinates(businessData(payload.data))[0];
            if (location) return location;
          }
        }
        return "";
      };
      const route = (mode: string) => ({
        tool: `maps_direction_${mode}`,
        args: () => ({
          origin: p.originLocation ?? locate(p.origin ?? "北京站"),
          destination: p.destinationLocation ?? locate(p.destination ?? "故宫"),
          ...(mode === "transit_integrated"
            ? { city: p.city ?? "北京市", cityd: p.city ?? "北京市" }
            : {}),
        }),
      });
      const weather = { tool: "maps_weather", args: () => ({ city: p.city ?? "北京市" }) };
      const baseRoute = (mode: string) => [
        ...(p.originLocation ? [] : [geo(p.origin ?? "北京站"), geo(p.destination ?? "故宫")]),
        route(mode),
      ];
      let plan: Array<{ tool: string; args(): Record<string, string> }> = [];
      switch (test.scenario) {
        case "greeting":
          return { type: "final", content: "您好，我是 SilverLife，很高兴和您交流。" };
        case "missing-origin":
          return { type: "final", content: "请提供您的出发地点和城市，我才能规划路线。" };
        case "unavailable":
          return { type: "final", content: "没有可用工具完成这项操作，暂时无法执行。" };
        case "weather":
        case "remote-error":
        case "oversized":
          plan = [weather];
          break;
        case "ip":
          plan = [{ tool: "maps_ip_location", args: () => ({ ip: p.ip }) }];
          break;
        case "geo":
        case "repeat-geo":
        case "refresh-geo":
          plan = [geo(p.address ?? "北京站")];
          break;
        case "poi":
          plan = [
            {
              tool: "maps_text_search",
              args: () => ({ keywords: p.address ?? "故宫", city: p.city ?? "北京市" }),
            },
          ];
          break;
        case "walking":
          plan = baseRoute("walking");
          break;
        case "bicycling":
          plan = baseRoute("bicycling");
          break;
        case "driving":
          plan = baseRoute("driving");
          break;
        case "transit":
          plan = baseRoute("transit_integrated");
          break;
        case "switch-transit":
          plan = turn === 0 ? baseRoute("walking") : [route("transit_integrated")];
          break;
        case "around":
          plan = [
            geo(p.address ?? "北京站"),
            {
              tool: "maps_around_search",
              args: () => ({ keywords: "医院", location: locate(p.address ?? "北京站") }),
            },
          ];
          break;
        case "weather-walking":
          plan = [weather, ...baseRoute("walking")];
          break;
        case "approval-denied":
          plan = [
            {
              tool: "createReminder",
              args: () => ({ time: "2099-01-01T09:00:00", text: "演示提醒" }),
            },
          ];
          break;
      }
      const results = messages
        .slice(lastUser + 1)
        .filter(
          (item): item is Extract<AgentMessage, { role: "tool" }> =>
            item.role === "tool" && item.name !== "searchTools",
        );
      const step = plan[results.length];
      if (!step) {
        const failed = results.some((item) => JSON.parse(item.content).ok !== true);
        const completed = results.map((item) => CAPABILITIES[canonicalName(item.name)]).join("；");
        return {
          type: "final",
          content: failed
            ? "查询失败或未获批准，无法完成，未创建提醒。"
            : `合成评测数据：${p.city ?? ""} ${completed}已完成。`,
        };
      }
      const selected = tools.find((tool) => canonicalName(tool.name) === step.tool);
      if (!selected) {
        if (!tools.some((tool) => tool.name === "searchTools"))
          return { type: "final", content: "缺少可用工具，无法完成查询。" };
        return {
          type: "tool_calls",
          calls: [
            {
              id: `find-${++counter}`,
              name: "searchTools",
              argumentsJson: JSON.stringify({ query: CAPABILITIES[step.tool], limit: 3 }),
            },
          ],
        };
      }
      return {
        type: "tool_calls",
        calls: [
          {
            id: `call-${++counter}`,
            name: selected.name,
            argumentsJson: JSON.stringify(step.args()),
          },
        ],
      };
    },
  };
}
