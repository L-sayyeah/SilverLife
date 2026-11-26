import { createUsdaMcpConfig } from "../src/mcp/usda.ts";
import { loadProjectEnv } from "../src/config/env.ts";
import { connectMcp } from "../src/mcp/client.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { toToolParameters } from "../src/mcp/schema.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

let stage = "configuration";

// A numeric quantity must not depend on a provider's decimal display precision.
function hasGramBasis(text: string, grams: number): boolean {
  const match = /^\*\*Basis:\*\*\s+([0-9]+(?:\.[0-9]+)?) g \(([0-9]+(?:\.[0-9]+)?)g\)$/mu.exec(
    text,
  );
  return Boolean(match && Number(match[1]) === grams && Number(match[2]) === grams);
}

async function main(): Promise<void> {
  loadProjectEnv();
  const config = createUsdaMcpConfig();
  const registry = new ToolRegistry();
  stage = "connection";
  const mcp = await attachMcpToHarness({
    registry,
    servers: [config],
    connector: async (server) => {
      const peer = await connectMcp(server);
      console.log("[USDA] Connected");
      return {
        async listTools() {
          stage = "discovery";
          const tools = await peer.listTools();
          console.log(`[USDA] Discovered ${tools.length} remote tool(s)`);
          for (const rule of server.tools) {
            stage = `schema validation (${rule.remoteName})`;
            const tool = tools.find((entry) => entry.name === rule.remoteName);
            if (!tool) throw new Error("USDA_APPROVED_TOOL_MISSING");
            toToolParameters(tool.inputSchema);
          }
          console.log(`[USDA] Approved schemas validated: ${server.tools.length}`);
          stage = "registration";
          return tools;
        },
        async callTool(name, args, signal) {
          stage = `remote call (${name})`;
          const result = await peer.callTool(name, args, signal);
          stage = `adapter and result budget (${name})`;
          return result;
        },
        close: () => peer.close(),
      };
    },
  });

  try {
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine(mcp.policyRules),
    });
    let callId = 0;
    async function execute(remoteName: string, args: Record<string, unknown>): Promise<string> {
      stage = `policy and arguments (${remoteName})`;
      const entry = mcp.tools.find((tool) => tool.remoteName === remoteName);
      if (!entry) throw new Error("USDA_TOOL_MISSING");
      const message = await executor.execute({
        id: `usda-smoke-${++callId}`,
        name: entry.localName,
        argumentsJson: JSON.stringify(args),
      });
      const result = JSON.parse(message.content);
      if (
        result.ok !== true ||
        result.data?.source !== "mcp" ||
        result.data?.serverId !== "usda" ||
        result.data?.toolName !== remoteName ||
        typeof result.data?.text !== "string"
      ) {
        const code: unknown = result.error?.code;
        const known = [
          "MCP_REMOTE_TOOL_FAILED",
          "MCP_UNSUPPORTED_CONTENT",
          "MCP_RESULT_TOO_LARGE",
          "TOOL_RESULT_TRUNCATED",
          "TOOL_TIMEOUT",
          "EXECUTION_FAILED",
          "INVALID_ARGUMENTS",
        ];
        console.error(
          `[USDA] Tool error code: ${typeof code === "string" && known.includes(code) ? code : "UNKNOWN_TOOL_ERROR"}`,
        );
        throw new Error("USDA_EXECUTOR_RESULT_FAILED");
      }
      stage = `business text validation (${remoteName})`;
      return result.data.text;
    }

    // 使用搜索返回的 ID，不依赖手工猜测或固化的 USDA ID。
    const ids: number[] = [];
    for (const query of ["banana raw", "apple raw"]) {
      const text = await execute("usda_search_foods", { query, pageSize: 1 });
      const matches = [...text.matchAll(/^\*\*FDC ID:\*\* ([1-9]\d*) \| \*\*Type:\*\* (.+)$/gmu)];
      const id = Number(matches[0]?.[1]);
      if (
        matches.length !== 1 ||
        !Number.isSafeInteger(id) ||
        ids.includes(id) ||
        !text.includes("**Nutrients (per 100g):**")
      )
        throw new Error("USDA_SEARCH_DATA_INVALID");
      ids.push(id);
      console.log(`[USDA] usda_search_foods: PASS (${text.length} text characters)`);
    }

    const detail = await execute("usda_get_food", {
      fdcId: ids[0],
      nutrients: [1003, 1008],
      quantity: 200,
      unit: "g",
    });
    if (
      !detail.includes(`**FDC ID:** ${ids[0]} | **Type:**`) ||
      !hasGramBasis(detail, 200) ||
      !/^- \*\*Protein\*\* \(ID: 1003, SR#: \d+\): \d+(?:\.\d+)? g$/mu.test(detail) ||
      !/^- \*\*Energy\*\* \(ID: 1008, SR#: \d+\): \d+(?:\.\d+)? kcal$/mu.test(detail)
    )
      throw new Error("USDA_DETAIL_DATA_INVALID");
    console.log(`[USDA] usda_get_food: PASS (${detail.length} text characters)`);

    const comparison = await execute("usda_compare_foods", {
      fdcIds: ids,
      nutrients: [1003, 1008],
      quantity: 100,
      unit: "g",
    });
    if (
      !hasGramBasis(comparison, 100) ||
      !ids.every((id) => comparison.includes(`(FDC ID: ${id}, type:`)) ||
      !/^\| Protein \(g\) \[ID:1003\] \| \d+(?:\.\d+)? \| \d+(?:\.\d+)? \|$/mu.test(comparison) ||
      !/^\| Energy \(kcal\) \[ID:1008\] \| \d+(?:\.\d+)? \| \d+(?:\.\d+)? \|$/mu.test(comparison)
    )
      throw new Error("USDA_COMPARISON_DATA_INVALID");
    console.log(`[USDA] usda_compare_foods: PASS (${comparison.length} text characters)`);
    console.log("[USDA] Smoke test passed");
  } finally {
    await mcp.close();
  }
}

await main().catch(() => {
  console.error(`[USDA] MCP smoke test failed at: ${stage}`);
  if (stage === "configuration")
    console.error("[USDA] 请设置 USDA_MCP_URL，例如 https://your-usda-mcp.example/mcp");
  process.exitCode = 1;
});
