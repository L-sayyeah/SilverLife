import Type from "typebox";
import { loadProjectEnv } from "../src/config/env.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";
import { prepareToolDiscovery } from "../src/app/tool-discovery.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { SEARCH_TOOLS_NAME } from "../src/tools/discovery/search-tool.ts";

const sample = "SilverLife Runtime 测试";
let stage = "configuration and indexing";

async function main(): Promise<void> {
  loadProjectEnv();
  const registry = new ToolRegistry();
  registry.register(
    defineTool({
      name: "echoText",
      description: "原样回显给定文字，不修改文字内容。",
      parameters: Type.Object({ text: Type.String() }, { additionalProperties: false }),
      execute: ({ text }) => ({ text }),
    }),
  );
  registry.register(
    defineTool({
      name: "countCharacters",
      description: "统计给定文字的字符个数，返回一个数字。",
      parameters: Type.Object({ text: Type.String() }, { additionalProperties: false }),
      execute: ({ text }) => ({ count: [...text].length }),
    }),
  );
  const policyEngine = new PolicyEngine([
    { toolName: SEARCH_TOOLS_NAME, effect: "read" },
    { toolName: "echoText", effect: "read" },
    { toolName: "countCharacters", effect: "read" },
  ]);
  const discovery = await prepareToolDiscovery({ registry, policyEngine });
  if (!discovery) throw new Error("Embedding environment variables required");
  console.log(`[Discovery] Indexed ${discovery.indexedTools} tool(s)`);
  console.log(
    "[Discovery] Real Embedding + scripted model + local tools (no LLM or MCP credentials needed)",
  );
  let round = 0;
  const agent = new AgentRuntime(
    {
      async generate(messages, tools) {
        console.log(
          `[Discovery] Model round ${++round}:`,
          tools.map((tool) => tool.name),
        );
        if (round === 1) {
          stage = "resident search tool";
          if (tools.length !== 1 || tools[0]?.name !== SEARCH_TOOLS_NAME)
            throw new Error("Search tool not resident");
          return {
            type: "tool_calls",
            calls: [
              {
                id: "find-echo",
                name: SEARCH_TOOLS_NAME,
                argumentsJson: JSON.stringify({ query: "原样回显给定文字", limit: 1 }),
              },
            ],
          };
        }
        if (round === 2) {
          stage = "semantic selection and schema loading";
          const echo = tools.find((tool) => tool.name === "echoText");
          if (!echo || !tools.some((tool) => tool.name === SEARCH_TOOLS_NAME))
            throw new Error("Echo tool not loaded");
          return {
            type: "tool_calls",
            calls: [
              {
                id: "echo-runtime",
                name: echo.name,
                argumentsJson: JSON.stringify({ text: sample }),
              },
            ],
          };
        }
        stage = "executor result";
        const message = messages.find(
          (item) => item.role === "tool" && item.toolCallId === "echo-runtime",
        );
        const payload = message?.content ? JSON.parse(message.content) : null;
        if (payload?.ok !== true || payload.data?.text !== sample)
          throw new Error("Echo result mismatch");
        return { type: "final", content: payload.data.text };
      },
    },
    registry,
    {
      policyEngine,
      toolExposure: discovery.toolExposure,
      maxModelCalls: 3,
      maxToolCalls: 2,
      onEvent(event) {
        if (event.type === "tools_exposed") {
          console.log(
            "[Discovery] tools_exposed:",
            JSON.stringify({ source: event.source, toolNames: event.toolNames }),
          );
        }
        if (event.type === "tool_started") console.log(`[ToolCall] ${event.toolName}`);
      },
    },
  );
  stage = "runtime";
  const result = await agent.run(`请原样回显：${sample}`);
  if (
    result.status !== "completed" ||
    result.text !== sample ||
    result.modelCalls !== 3 ||
    result.toolCalls !== 2
  ) {
    throw new Error("Runtime check incomplete");
  }
  console.log(
    "[Discovery] Runtime tool discovery check passed (3 scripted model rounds, 2 tool calls)",
  );
}

await main().catch(() => {
  console.error(`[Discovery] Runtime check failed at: ${stage}`);
  console.error(
    "[Discovery] 检查 Embedding 配置、服务响应及语义检索是否选中了 echoText；不输出密钥或底层异常。",
  );
  process.exitCode = 1;
});
