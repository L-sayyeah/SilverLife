import { strict as assert } from "node:assert";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

async function main(): Promise<void> {
  // 1. 创建 MCP Client
  const client = new Client({
    name: "silverlife-mcp-client",
    version: "0.1.0",
  });

  // 2. 配置外部 MCP Server 的启动方式
  const transport = new StdioClientTransport({
    command: "pnpm",
    args: ["exec", "mcp-server-everything", "stdio"],
    cwd: process.cwd(),
    stderr: "inherit",
  });

  try {
    // 3. 建立连接，执行 MCP 初始化协商
    console.log("[MCP] Connecting...");

    await client.connect(transport, {
      timeout: 15_000,
    });

    const serverInfo = client.getServerVersion();

    console.log("[MCP] Connected!");
    console.log("[MCP] Server:", serverInfo);

    // 4. 发现外部 MCP Server 提供的工具
    const { tools } = await client.listTools(undefined, { timeout: 10_000 });

    console.log(`[MCP] Discovered ${tools.length} tools`);

    console.table(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description?.slice(0, 80) ?? "",
      })),
    );

    // 5. 找到准备调用的 echo 工具
    const echoTool = tools.find((tool) => tool.name === "echo");

    assert.ok(echoTool, "External MCP Server has no echo tool");

    console.log("[MCP] Echo input schema:", JSON.stringify(echoTool.inputSchema, null, 2));

    // 6. 发起一次真实 MCP 工具调用
    const message = "Hello SilverLife MCP";

    const result = await client.callTool(
      {
        name: "echo",
        arguments: { message },
      },
      {
        timeout: 10_000,
      },
    );

    // 7. 检查 MCP 业务执行结果
    if (result.isError) {
      throw new Error("MCP echo returned a tool execution error");
    }

    const texts = result.content.flatMap((block) => (block.type === "text" ? [block.text] : []));

    console.log("[MCP] Tool result:", texts);

    assert.ok(
      texts.some((text) => text.includes(message)),
      "Echo response does not contain the input",
    );

    console.log("[MCP] Smoke test passed");
  } finally {
    // 8. 关闭连接和外部 Server 进程
    await client.close();
    console.log("[MCP] Connection closed");
  }
}

main().catch((error: unknown) => {
  console.error("[MCP] Smoke test failed:", error);
  process.exitCode = 1;
});
