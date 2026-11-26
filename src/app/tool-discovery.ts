import { PolicyEngine } from "../policy/engine.ts";
import { DEFAULT_EXECUTION_LIMITS } from "../config/limits.ts";
import type { ToolApprovalHandler } from "../policy/approval.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { HttpEmbeddingProvider } from "../tools/discovery/embedding-provider.ts";
import type { ToolExposureOptions } from "../tools/discovery/exposure.ts";
import { createSearchToolsTool, SEARCH_TOOLS_NAME } from "../tools/discovery/search-tool.ts";
import { createSemanticToolDiscovery } from "../tools/discovery/semantic-adapter.ts";
import {
  SemanticToolRetriever,
  type ToolKnowledge,
} from "../tools/discovery/semantic-retriever.ts";

/** 在全部 Native、Skill、Workflow 和 MCP 工具注册完成后调用。 */
export async function prepareToolDiscovery(options: {
  registry: ToolRegistry;
  policyEngine: PolicyEngine;
  approvalHandler?: ToolApprovalHandler;
}): Promise<{ toolExposure: ToolExposureOptions; indexedTools: number } | undefined> {
  const endpoint = process.env.EMBEDDING_ENDPOINT?.trim();
  const apiKey = process.env.EMBEDDING_API_KEY?.trim();
  const model = process.env.EMBEDDING_MODEL?.trim();
  if (!endpoint && !apiKey && !model) return undefined;
  if (!endpoint || !apiKey || !model) {
    throw new Error("请完整设置 EMBEDDING_ENDPOINT、EMBEDDING_API_KEY、EMBEDDING_MODEL");
  }
  if (!options.policyEngine.evaluate(SEARCH_TOOLS_NAME).allowed) {
    throw new Error("searchTools 必须登记为允许使用的只读工具");
  }
  if (options.registry.get(SEARCH_TOOLS_NAME)) {
    throw new Error("searchTools 已注册，不能重复装配工具搜索");
  }

  const cards: ToolKnowledge[] = [];
  for (const spec of options.registry.listSpecs()) {
    const decision = options.policyEngine.evaluate(spec.name);
    if (
      !decision.allowed &&
      !(decision.code === "POLICY_APPROVAL_REQUIRED" && options.approvalHandler)
    ) {
      continue;
    }
    // 只发送本地登记的工具元数据；不发送会话、用户参数或凭据。
    const schema = spec.parameters as { properties?: Record<string, unknown>; required?: string[] };
    cards.push({
      name: spec.name,
      description: spec.description,
      capabilities: [spec.description],
      useCases: [],
      limitations: decision.allowed ? [] : ["执行前必须获得用户明确审批"],
      inputSummary: JSON.stringify({
        fields: Object.keys(schema.properties ?? {}),
        required: schema.required ?? [],
      }).slice(0, 1024),
      effect: decision.allowed ? "read" : "write",
    });
  }

  let retriever: SemanticToolRetriever;
  try {
    retriever = new SemanticToolRetriever(new HttpEmbeddingProvider({ endpoint, apiKey, model }));
    if (cards.length > 0) await retriever.build(cards);
  } catch {
    // 不向 CLI 透传可能包含 Endpoint 或凭据的底层网络异常。
    throw new Error("工具向量索引初始化失败，请检查 Embedding 配置、模型权限和网络");
  }
  // 索引完整构建成功后再注册，避免留下半成品启动状态。
  options.registry.register(createSearchToolsTool());
  return {
    indexedTools: cards.length,
    toolExposure: {
      discovery:
        cards.length > 0 ? createSemanticToolDiscovery(retriever) : { discover: async () => [] },
      maxActiveTools: DEFAULT_EXECUTION_LIMITS.activeTools,
      agenticSearch: {
        maxInitialTools: 0,
        maxSearchCallsPerRun: DEFAULT_EXECUTION_LIMITS.toolSearchCalls,
        searchTimeoutMs: 30_000,
      },
    },
  };
}
