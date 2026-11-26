import Type from "typebox";
import { loadProjectEnv } from "../src/config/env.ts";
import { Compile } from "typebox/compile";

import { createAmapMcpConfig } from "../src/mcp/amap.ts";
import { connectMcp } from "../src/mcp/client.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { toToolParameters } from "../src/mcp/schema.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";

// 根据已验证的 maps_weather 返回格式检查业务数据，不能只检查 isError。
const weatherResult = Compile(
  Type.Object({
    city: Type.String({ minLength: 1 }),
    forecasts: Type.Array(
      Type.Object({
        date: Type.String({ minLength: 1 }),
        dayweather: Type.String({ minLength: 1 }),
        nightweather: Type.String({ minLength: 1 }),
        daytemp: Type.String({ minLength: 1 }),
        nighttemp: Type.String({ minLength: 1 }),
      }),
      { minItems: 1 },
    ),
  }),
);

let stage = "configuration";

function logValue(label: string, value: unknown): void {
  const key = process.env.AMAP_MAPS_API_KEY?.trim();
  const secrets = key ? [JSON.stringify(key).slice(1, -1), encodeURIComponent(key), key] : [];
  const text = JSON.stringify(
    value,
    (_field, item: unknown) => {
      if (typeof item !== "string") return item;
      return secrets.reduce((redacted, secret) => redacted.replaceAll(secret, "[REDACTED]"), item);
    },
    2,
  );
  // 仅限制诊断输出长度；校验和执行始终使用完整结果。
  const maxChars = DEFAULT_CONTENT_LIMITS.toolResultChars;
  console.log(
    label,
    text.length > maxChars ? `${text.slice(0, maxChars)}\n[display truncated]` : text,
  );
}

async function main(): Promise<void> {
  loadProjectEnv();
  const config = createAmapMcpConfig();
  const registry = new ToolRegistry();
  stage = "connection";
  const mcp = await attachMcpToHarness({
    registry,
    servers: [config],
    connector: async (server) => {
      const peer = await connectMcp(server);
      console.log("[AMAP] Connected");
      return {
        async listTools() {
          stage = "discovery";
          const tools = await peer.listTools();
          logValue(
            "[AMAP] Available tools:",
            tools.map((tool) => tool.name),
          );
          const weather = tools.find((tool) => tool.name === "maps_weather");
          if (!weather) throw new Error("AMAP_WEATHER_TOOL_MISSING");
          logValue("[AMAP] Weather schema:", weather.inputSchema);
          // Manager 会再次执行校验；这里预检以便定位到具体批准工具并安全输出原因。
          for (const rule of server.tools) {
            stage = `schema validation (${rule.remoteName})`;
            const remote = tools.find((tool) => tool.name === rule.remoteName);
            if (!remote) throw new Error("AMAP_APPROVED_TOOL_MISSING");
            try {
              toToolParameters(remote.inputSchema);
            } catch (error) {
              logValue("[AMAP] Schema validation error:", {
                tool: rule.remoteName,
                reason: error instanceof Error ? error.message : "Invalid schema",
              });
              throw error;
            }
          }
          console.log("[AMAP] Approved schemas validated:", server.tools.length);
          stage = "registration";
          return tools;
        },
        async callTool(name, args, signal) {
          stage = "remote call";
          const result = await peer.callTool(name, args, signal);
          logValue("[AMAP] Result summary:", {
            isError: result.isError,
            contentTypes: result.content.map((block) => block.type),
            textChars: result.content.reduce(
              (total, block) => total + (block.text?.length ?? 0),
              0,
            ),
          });
          logValue("[AMAP] Raw result:", result);
          stage = "adapter and result budget";
          return result;
        },
        close: () => peer.close(),
      };
    },
  });

  try {
    const weather = mcp.tools.find((tool) => tool.remoteName === "maps_weather");
    if (!weather) throw new Error("AMAP_WEATHER_TOOL_MISSING");
    console.log("[AMAP] Schema accepted as:", weather.localName);
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine(mcp.policyRules),
    });
    stage = "policy and arguments";
    const result = await executor.execute({
      id: "amap-weather-smoke",
      name: weather.localName,
      argumentsJson: JSON.stringify({ city: "北京市" }),
    });
    const payload = JSON.parse(result.content);
    logValue("[AMAP] Executor result:", payload);
    if (
      payload.ok !== true ||
      payload.data?.source !== "mcp" ||
      payload.data?.serverId !== "amap" ||
      payload.data?.toolName !== "maps_weather" ||
      typeof payload.data?.text !== "string"
    ) {
      throw new Error("AMAP_EXECUTOR_RESULT_FAILED");
    }

    stage = "weather data validation";
    const data: unknown = JSON.parse(payload.data.text);
    if (!weatherResult.Check(data)) throw new Error("AMAP_WEATHER_DATA_INVALID");
    console.log("[AMAP] Schema, Policy, arguments, result budgets and weather data passed");
    console.log("[AMAP] Smoke test passed");
  } finally {
    await mcp.close();
  }
}

await main().catch(() => {
  // 不打印可能携带 Key 的 URL、远端异常对象或调用栈。
  console.error(`[AMAP] MCP smoke test failed at: ${stage}`);
  if (stage === "configuration") console.error("[AMAP] 请在当前终端设置 AMAP_MAPS_API_KEY");
  process.exitCode = 1;
});
