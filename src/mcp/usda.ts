import type { McpServerConfig } from "./types.ts";

/** 由可信终端配置启用；远端工具目录不自动扩大本地白名单。 */
export function createUsdaMcpConfig(): McpServerConfig {
  const endpoint = process.env.USDA_MCP_URL?.trim();
  if (!endpoint) throw new Error("请先设置 USDA_MCP_URL，填写完整的 Streamable HTTP MCP 地址");

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("USDA_MCP_URL 不是有效的完整 URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error("USDA_MCP_URL 须使用 HTTPS；本机回环地址可使用 HTTP");
  if (url.username || url.password || url.hash)
    throw new Error("USDA_MCP_URL 不支持 URL 用户名、密码或片段；认证可使用 USDA_MCP_TOKEN");
  if (/\/(?:sse|health|info)\/?$/u.test(url.pathname))
    throw new Error("USDA_MCP_URL 应填写 Streamable HTTP 接口（通常为 /mcp）");

  return {
    id: "usda",
    transport: {
      kind: "http",
      url: url.toString(),
      ...(url.protocol === "http:" ? { allowInsecureLoopback: true } : {}),
      ...(process.env.USDA_MCP_TOKEN?.trim() ? { tokenEnv: "USDA_MCP_TOKEN" } : {}),
    },
    tools: [
      {
        remoteName: "usda_search_foods",
        description:
          "USDA 食材营养搜索：query 用英文食材名、生熟状态或 UPC；pageSize 建议3，最多50。返回 fdcId 和每100g营养预览；先核对食品匹配，再查营养详情或比较。dataType 默认 SR Legacy，可选 Foundation、Survey (FNDDS)、Branded；brandOwner 限品牌。",
        effect: "read",
      },
      {
        remoteName: "usda_get_food",
        description:
          "USDA 单个食材营养详情：fdcId 用搜索返回值；nutrients 可筛选ID：蛋白质1003、脂肪1004、碳水1005、热量1008、纤维1079、钠1093、钙1087、铁1089。默认每100g；指定 quantity 须同时传 unit，优先用g。保留生熟状态、来源和单位，缺失不当作0。",
        effect: "read",
      },
      {
        remoteName: "usda_compare_foods",
        description:
          "USDA 食材营养比较：fdcIds 用搜索所得2～5个ID，核对生熟状态后直接比较，无需逐个查详情。默认每100g和12种常见营养素；nutrients 可指定ID，如蛋白质1003、脂肪1004、碳水1005、热量1008、钠1093；quantity/unit 调整共同份量，仅g/oz/lb/kg。表中“—”或缺失不等于0，标明来源与重量。",
        effect: "read",
      },
    ],
  };
}
