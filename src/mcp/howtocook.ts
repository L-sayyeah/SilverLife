import type { McpServerConfig } from "./types.ts";
import { HOWTOCOOK_CONTENT_LIMITS } from "../config/limits.ts";

/** 地址和认证由应用环境提供；不接受模型生成的 Server 配置。 */
export function createHowToCookMcpConfig(): McpServerConfig {
  const endpoint = process.env.HOWTOCOOK_MCP_URL?.trim();
  if (!endpoint) throw new Error("请先设置 HOWTOCOOK_MCP_URL，填写完整的 Streamable HTTP MCP 地址");

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    // URL 异常可能包含私有地址，使用固定提示。
    throw new Error("HOWTOCOOK_MCP_URL 不是有效的完整 URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error("HOWTOCOOK_MCP_URL 须使用 HTTPS；本机回环地址可使用 HTTP");
  if (url.username || url.password || url.hash)
    throw new Error(
      "HOWTOCOOK_MCP_URL 不支持 URL 用户名、密码或片段；认证可使用 HOWTOCOOK_MCP_TOKEN",
    );
  if (/\/(?:sse|health|info)\/?$/u.test(url.pathname))
    throw new Error("HOWTOCOOK_MCP_URL 应填写 Streamable HTTP 接口（通常为 /mcp）");

  return {
    id: "howtocook",
    compactJsonText: true,
    maxTextChars: HOWTOCOOK_CONTENT_LIMITS.mcpTextChars,
    transport: {
      kind: "http",
      url: url.toString(),
      ...(url.protocol === "http:" ? { allowInsecureLoopback: true } : {}),
      ...(process.env.HOWTOCOOK_MCP_TOKEN?.trim() ? { tokenEnv: "HOWTOCOOK_MCP_TOKEN" } : {}),
    },
    tools: [
      {
        remoteName: "mcp_howtocook_getAllRecipes",
        description:
          "HowToCook：查询全部菜谱目录，仅在用户明确要求浏览全部目录时使用；返回量较大，通常优先按菜名或分类查询",
        effect: "read",
      },
      {
        remoteName: "mcp_howtocook_getRecipesByCategory",
        description:
          "HowToCook：按分类查询菜谱，category 使用参数 Schema 中的合法分类；查看完整做法时再按返回的菜名或 ID 查询详情",
        effect: "read",
      },
      {
        remoteName: "mcp_howtocook_getRecipeById",
        description:
          "HowToCook：根据 query 中的菜名、关键词或 ID 查询食材和做法；按目录名称匹配，如西红柿炒鸡蛋，不保证别名匹配；error 表示未找到，possibleMatches 是候选目录，不能当作完整菜谱",
        effect: "read",
      },
      {
        remoteName: "mcp_howtocook_whatToEat",
        description:
          "HowToCook：按 peopleCount 用餐人数推荐今天吃什么、晚餐菜品组合；不支持传入忌口和过敏原，有这些限制时应使用膳食计划工具",
        effect: "read",
      },
      {
        remoteName: "mcp_howtocook_recommendMeals",
        description:
          "HowToCook：根据 peopleCount 人数、allergies 过敏原、avoidItems 忌口规划一周菜单及购物清单；如实传递用户限制，结果是烹饪参考，仍需核对食材",
        effect: "read",
      },
    ],
  };
}
