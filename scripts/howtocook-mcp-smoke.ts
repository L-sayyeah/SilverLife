import Type from "typebox";
import { loadProjectEnv } from "../src/config/env.ts";
import { Compile } from "typebox/compile";
import { createHowToCookMcpConfig } from "../src/mcp/howtocook.ts";
import { connectMcp } from "../src/mcp/client.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { toToolParameters } from "../src/mcp/schema.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { DEFAULT_CONTENT_LIMITS, HOWTOCOOK_CONTENT_LIMITS } from "../src/config/limits.ts";

const name = Type.String({ minLength: 1 });
const dish = Type.Object({ id: name, name });
const dishes = Type.Array(dish, { minItems: 1 });
const day = Type.Object({ day: name, breakfast: dishes, lunch: dishes, dinner: dishes });
// 按上游返回结构验证业务数据；MCP/Executor 的 ok 不能证明查到了菜谱。
const checks = [
  {
    tool: "mcp_howtocook_getRecipeById",
    // 上游目录名称为“西红柿炒鸡蛋的做法”；名称匹配不支持任意同义词。
    args: { query: "西红柿炒鸡蛋" },
    validator: Compile(
      Type.Object({
        id: name,
        name,
        ingredients: Type.Array(Type.Object({ name }), { minItems: 1 }),
        steps: Type.Array(Type.Object({ step: Type.Integer({ minimum: 1 }), description: name }), {
          minItems: 1,
        }),
      }),
    ),
  },
  {
    tool: "mcp_howtocook_whatToEat",
    args: { peopleCount: 2 },
    validator: Compile(Type.Object({ peopleCount: Type.Literal(2), dishes })),
  },
  {
    tool: "mcp_howtocook_recommendMeals",
    args: { peopleCount: 2, allergies: ["虾"], avoidItems: ["香菜"] },
    validator: Compile(
      Type.Object({
        weekdays: Type.Array(day, { minItems: 5, maxItems: 5 }),
        weekend: Type.Array(day, { minItems: 2, maxItems: 2 }),
        groceryList: Type.Object({
          ingredients: Type.Array(Type.Object({ name }), { minItems: 1 }),
          shoppingPlan: Type.Object({
            fresh: Type.Array(name),
            pantry: Type.Array(name),
            spices: Type.Array(name),
            others: Type.Array(name),
          }),
        }),
      }),
    ),
  },
];

let stage = "configuration";

async function main(): Promise<void> {
  loadProjectEnv();
  const config = createHowToCookMcpConfig();
  const registry = new ToolRegistry();
  stage = "connection";
  const mcp = await attachMcpToHarness({
    registry,
    servers: [config],
    connector: async (server) => {
      const peer = await connectMcp(server);
      console.log("[HowToCook] Connected");
      return {
        async listTools() {
          stage = "discovery";
          const tools = await peer.listTools();
          console.log(`[HowToCook] Discovered ${tools.length} remote tool(s)`);
          for (const rule of server.tools) {
            stage = `schema validation (${rule.remoteName})`;
            const remote = tools.find((tool) => tool.name === rule.remoteName);
            if (!remote) throw new Error("HOWTOCOOK_APPROVED_TOOL_MISSING");
            toToolParameters(remote.inputSchema);
          }
          console.log(`[HowToCook] Approved schemas validated: ${server.tools.length}`);
          stage = "registration";
          return tools;
        },
        async callTool(toolName, args, signal) {
          stage = `remote call (${toolName})`;
          const result = await peer.callTool(toolName, args, signal);
          // 只输出本地已知工具名、类型枚举和数字，不输出私有正文或异常消息。
          console.log(
            "[HowToCook] Result metadata:",
            JSON.stringify({
              tool: toolName,
              isError: result.isError,
              contentTypes: result.content.map((block) =>
                ["text", "image", "audio", "resource", "resource_link"].includes(block.type)
                  ? block.type
                  : "unknown",
              ),
              rawTextChars:
                result.content.reduce((sum, block) => sum + (block.text?.length ?? 0), 0) +
                Math.max(0, result.content.length - 1),
              rawTextLimit: DEFAULT_CONTENT_LIMITS.mcpJsonInputChars,
              compactTextLimit: server.maxTextChars ?? DEFAULT_CONTENT_LIMITS.mcpTextChars,
              toolResultLimit: HOWTOCOOK_CONTENT_LIMITS.toolResultChars,
            }),
          );
          stage = `adapter and result budget (${toolName})`;
          return result;
        },
        close: () => peer.close(),
      };
    },
  });

  try {
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine(mcp.policyRules),
      resultBudget: { maxOutputChars: HOWTOCOOK_CONTENT_LIMITS.toolResultChars },
    });
    for (const check of checks) {
      stage = `policy and arguments (${check.tool})`;
      const entry = mcp.tools.find((tool) => tool.remoteName === check.tool);
      if (!entry) throw new Error("HOWTOCOOK_TOOL_MISSING");
      const message = await executor.execute({
        id: `howtocook-smoke-${check.tool}`,
        name: entry.localName,
        argumentsJson: JSON.stringify(check.args),
      });
      const result = JSON.parse(message.content);
      if (result.ok !== true) {
        const code = result.error?.code;
        const known = [
          "MCP_ARGUMENTS_INVALID",
          "MCP_REMOTE_TOOL_FAILED",
          "MCP_UNSUPPORTED_CONTENT",
          "MCP_RESULT_TOO_LARGE",
          "TOOL_RESULT_TRUNCATED",
          "TOOL_TIMEOUT",
          "EXECUTION_FAILED",
          "INVALID_ARGUMENTS",
        ];
        console.error(
          `[HowToCook] Tool error code: ${known.includes(code) ? code : "UNKNOWN_TOOL_ERROR"}`,
        );
        throw new Error("HOWTOCOOK_EXECUTOR_RESULT_FAILED");
      }
      if (
        result.data?.source !== "mcp" ||
        result.data?.serverId !== "howtocook" ||
        result.data?.toolName !== check.tool ||
        typeof result.data?.text !== "string"
      )
        throw new Error("HOWTOCOOK_EXECUTOR_RESULT_FAILED");
      stage = `business data validation (${check.tool})`;
      const data: unknown = JSON.parse(result.data.text);
      if (
        (typeof data === "object" && data !== null && "error" in data) ||
        !check.validator.Check(data)
      )
        throw new Error("HOWTOCOOK_BUSINESS_DATA_INVALID");
      console.log(`[HowToCook] ${check.tool}: PASS (${result.data.text.length} text characters)`);
    }
    console.log("[HowToCook] Smoke test passed");
  } finally {
    await mcp.close();
  }
}

await main().catch(() => {
  // 不输出私有地址、Token、远端结果正文或底层异常。
  console.error(`[HowToCook] MCP smoke test failed at: ${stage}`);
  if (stage === "configuration")
    console.error(
      "[HowToCook] 请检查 HOWTOCOOK_MCP_URL；使用完整 Streamable HTTP 地址（通常为 /mcp）",
    );
  process.exitCode = 1;
});
