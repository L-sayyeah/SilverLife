import type { DiscoveredMcpTool, McpServerConfig } from "./types.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { SESSION_REUSE_LIMITS } from "../config/limits.ts";

/** 只缓存确实包含有效坐标、没有显式业务错误的地理编码文本。 */
function reusableGeocode(data: unknown): boolean {
  if (!data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string")
    return false;
  let hasLocation = false;
  let hasError = false;
  try {
    JSON.parse(data.text, (key, value: unknown) => {
      if (key === "status" && (value === "0" || value === 0)) hasError = true;
      if (key === "error" && value) hasError = true;
      if (
        key === "location" &&
        typeof value === "string" &&
        /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(value.trim())
      ) {
        const [longitude, latitude] = value.split(",").map(Number);
        if (Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90) hasLocation = true;
      }
      return value;
    });
    return hasLocation && !hasError;
  } catch {
    return false;
  }
}

/** 在本地批准目录中显式启用；缓存实例由每个 Session 单独持有。 */
export function enableAmapGeocodeCache(
  registry: ToolRegistry,
  tools: readonly DiscoveredMcpTool[],
): void {
  for (const entry of tools) {
    if (
      entry.serverId !== "amap" ||
      !["maps_geo", "maps_text_search", "maps_search_detail"].includes(entry.remoteName) ||
      entry.effect !== "read"
    )
      continue;
    const tool = registry.get(entry.localName);
    if (tool)
      tool.resultCache = {
        ttlMs: SESSION_REUSE_LIMITS.geocodeTtlMs,
        shouldCache:
          entry.remoteName === "maps_text_search"
            ? (data) => {
                if (
                  !data ||
                  typeof data !== "object" ||
                  !("text" in data) ||
                  typeof data.text !== "string"
                )
                  return false;
                try {
                  const parsed = JSON.parse(data.text);
                  return (
                    Array.isArray(parsed.pois) &&
                    parsed.pois.some((p: { id?: unknown }) => typeof p?.id === "string")
                  );
                } catch {
                  return false;
                }
              }
            : reusableGeocode,
      };
  }
}

export function createAmapMcpConfig(): McpServerConfig {
  const key = process.env.AMAP_MAPS_API_KEY?.trim();

  if (!key) {
    throw new Error("请先设置 AMAP_MAPS_API_KEY");
  }

  const url = new URL("https://mcp.amap.com/mcp");
  url.searchParams.set("key", key);

  return {
    id: "amap",
    textProjection: "amap-route-v1",
    transport: {
      kind: "http",
      url: url.toString(),
    },

    tools: [
      {
        remoteName: "maps_weather",
        description: "查询指定城市的天气和天气预报",
        effect: "read",
      },
      {
        remoteName: "maps_ip_location",
        description: "根据IP地址查询大致地理位置",
        effect: "read",
      },
      {
        remoteName: "maps_geo",
        description:
          "将地址或地名解析为经纬度坐标；仅有地名时先解析起终点。同一会话已有相同地址和城市的成功结果时可复用；地点或入口变化需重新解析",
        effect: "read",
      },
      {
        remoteName: "maps_direction_driving",
        description:
          "根据起终点经纬度（经度,纬度）查询驾车路线、距离及预计用时；只有地名时先搜索地址解析工具，不能直接传地名",
        effect: "read",
      },
      {
        remoteName: "maps_direction_bicycling",
        description:
          "根据起终点经纬度（经度,纬度）查询骑行路线、距离及预计用时；只有地名时先搜索地址解析工具，不能直接传地名",
        effect: "read",
      },
      {
        remoteName: "maps_direction_walking",
        description:
          "根据起终点经纬度（经度,纬度）查询步行路线、距离及预计用时；只有地名时先搜索地址解析工具，不能直接传地名",
        effect: "read",
      },
      {
        remoteName: "maps_direction_transit_integrated",
        description:
          "根据起终点经纬度和城市规划公交、地铁路线；只有地名时先搜索地址解析工具，不能直接传地名",
        effect: "read",
      },
      {
        remoteName: "maps_text_search",
        description: "根据关键词搜索地点及POI信息",
        effect: "read",
      },
      {
        remoteName: "maps_search_detail",
        description:
          "根据已搜索并选定的POI ID读取地点详情和位置；由路线业务工具使用，不需要用户输入坐标",
        effect: "read",
      },
      {
        remoteName: "maps_around_search",
        description: "查询指定位置附近的餐厅、医院、商店等地点",
        effect: "read",
      },
    ],
  };
}
