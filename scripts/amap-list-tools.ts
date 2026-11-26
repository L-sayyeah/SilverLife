import { connectMcp } from "../src/mcp/client.ts";
import { loadProjectEnv } from "../src/config/env.ts";
import { createAmapMcpConfig } from "../src/mcp/amap.ts";

async function main() {
  loadProjectEnv();
  console.log("[1] 正在读取高德 MCP 配置...");

  const config = createAmapMcpConfig();

  console.log("[2] 正在连接高德 MCP Server...");

  const client = await connectMcp(config);

  console.log("[3] MCP 连接成功，开始发现工具...");

  try {
    const tools = await client.listTools();

    console.log(`[4] 成功发现 ${tools.length} 个工具`);

    for (const tool of tools) {
      console.log(tool.name);
    }
  } finally {
    await client.close();
  }
}

main().catch(() => {
  console.error("高德 MCP 工具发现失败");
  process.exitCode = 1;
});
