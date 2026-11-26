import type { ToolRegistry } from "../tools/registry.ts";
import { createAmapMcpConfig } from "./amap.ts";
import { createHowToCookMcpConfig } from "./howtocook.ts";
import { createUsdaMcpConfig } from "./usda.ts";
import { attachMcpToHarness } from "./harness.ts";

import type { McpServerConfig } from "./types.ts";

export async function prepareMcpTools(
  registry: ToolRegistry,
  options: { allowPartial?: boolean } = {},
) {
  // 此处必须使用可信的应用配置，
  // 不能让 LLM 生成 command / args。
  const configs: McpServerConfig[] = [
    {
      id: "demo",

      transport: {
        kind: "stdio",
        command: "pnpm",
        args: ["exec", "mcp-server-everything", "stdio"],
      },

      tools: [
        {
          remoteName: "echo",
          description: "Echo an input message",
          effect: "read",
        },
      ],
    },
  ];

  // 只有配置了高德 Key 才启用；失败按宿主选择的严格或部分可用模式处理。
  if (process.env.AMAP_MAPS_API_KEY?.trim()) {
    configs.push(createAmapMcpConfig());
  }

  if (process.env.HOWTOCOOK_MCP_URL?.trim()) {
    configs.push(createHowToCookMcpConfig());
  }

  if (process.env.USDA_MCP_URL?.trim()) {
    configs.push(createUsdaMcpConfig());
  }

  return attachMcpToHarness({ registry, servers: configs, allowPartial: options.allowPartial });
}
