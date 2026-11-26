import { McpDiscoveryError } from "../mcp/harness.ts";
import type { McpConnectionReport } from "../mcp/types.ts";

const serviceNames: Record<string, string> = {
  howtocook: "食谱查询",
  amap: "地图出行",
  usda: "营养查询",
  demo: "本地演示工具",
};
export function unavailableServiceNames(reports: readonly McpConnectionReport[]) {
  return [
    ...new Set(
      reports
        .filter((r) => r.status === "failed")
        .map((r) =>
          Object.hasOwn(serviceNames, r.serverId) ? serviceNames[r.serverId]! : "外部查询",
        ),
    ),
  ];
}
export function mcpServiceWarnings(reports: readonly McpConnectionReport[]) {
  const names = unavailableServiceNames(reports);
  return names.length
    ? [`${names.join("、")}暂不可用，相关查询已暂停；聊天、看图及其他正常服务仍可使用。`]
    : [];
}

const stages = { connect: "连接", discovery: "工具发现", validation: "工具校验" };
const reasons = {
  MCP_CONNECTION_TIMEOUT: "连接超时",
  MCP_CONNECTION_REFUSED: "连接被拒绝",
  MCP_DNS_FAILED: "域名解析失败",
  MCP_TRANSPORT_FAILED: "网络或协议连接失败",
  MCP_TOOL_VALIDATION_FAILED: "本地批准工具或参数Schema校验失败",
};

/** Only fixed local copy and validated configured server IDs may reach UI/console. */
export function startupFailureDetails(error: unknown) {
  if (error instanceof McpDiscoveryError) {
    const failed = error.reports.filter((r) => r.status === "failed");
    const details = failed
      .map((r) => {
        const id = /^[a-z][a-z0-9_]{0,19}$/u.test(r.serverId) ? r.serverId : "unknown";
        return `${id}：${r.failureStage ? (stages[r.failureStage] ?? "初始化") : "初始化"}阶段，${r.reasonCode ? (reasons[r.reasonCode] ?? "服务不可用") : "服务不可用"}`;
      })
      .join("；");
    const features = unavailableServiceNames(failed).join("、");
    return {
      code: "MCP_DISCOVERY_FAILED",
      consoleMessage: `MCP 初始化失败（${details}）。请检查对应服务是否在线、连接地址和网络。`,
      userMessage: `${features || "外部工具"}服务暂时连接不上，服务初始化未完成。请稍后再试或联系维护人员。`,
    };
  }
  if (
    error instanceof Error &&
    error.message === "工具向量索引初始化失败，请检查 Embedding 配置、模型权限和网络"
  )
    return {
      code: "EMBEDDING_INITIALIZATION_FAILED",
      consoleMessage: "Embedding 工具索引初始化失败，请检查 Embedding 配置、权限和网络。",
      userMessage: "工具搜索服务暂时用不了，请稍后再试或联系维护人员。",
    };
  return {
    code: "RUNTIME_INITIALIZATION_FAILED",
    consoleMessage: "模型或工具初始化失败，请检查 .env 配置与服务连接。",
    userMessage: "回复服务初始化未完成，请稍后再试或联系维护人员。",
  };
}
