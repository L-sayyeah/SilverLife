import type { ToolRegistry } from "../tools/registry.ts";

import type { ToolPolicyRule } from "../policy/types.ts";

import { connectMcp } from "./client.ts";

import { McpManager } from "./manager.ts";

import { registerMcpTools } from "./adapter.ts";

import type { McpConnector, McpServerConfig, McpConnectionReport } from "./types.ts";

export class McpDiscoveryError extends Error {
  readonly reports: readonly McpConnectionReport[];
  constructor(reports: readonly McpConnectionReport[]) {
    super("MCP_DISCOVERY_FAILED");
    this.name = "McpDiscoveryError";
    this.reports = structuredClone(reports);
  }
}

export interface McpHarnessOptions {
  readonly registry: ToolRegistry;

  readonly servers: readonly McpServerConfig[];

  // 测试时可以注入 Fake MCP Client
  readonly connector?: McpConnector;
  /** Trusted host opt-in: failed servers contribute no tools or policy rules. */
  readonly allowPartial?: boolean;
}

export async function attachMcpToHarness(options: McpHarnessOptions) {
  const manager = new McpManager(options.connector ?? connectMcp);

  try {
    const reports = await manager.connectAll(options.servers);

    // 默认严格启动；可信宿主显式允许部分服务时，仅注册完整验证成功的目录。
    if (!options.allowPartial && reports.some((report) => report.status !== "ready")) {
      throw new McpDiscoveryError(reports);
    }

    const tools = manager.listTools();

    // 在注册前检查 Native Tool 名称冲突
    for (const tool of tools) {
      if (options.registry.get(tool.localName)) {
        throw new Error("MCP_TOOL_NAME_COLLISION");
      }
    }

    // 转换为原有 defineTool 并注册
    registerMcpTools(options.registry, manager);

    // 可信的 H2 策略输入；
    // 注册工具本身并不代表授权。
    const policyRules: ToolPolicyRule[] = tools.map((tool) => ({
      toolName: tool.localName,
      effect: tool.effect,
      enabled: true,
    }));

    return {
      manager,
      tools,
      reports,
      policyRules,

      async close() {
        await manager.close();
      },
    };
  } catch (error) {
    await manager.close();
    throw error;
  }
}
