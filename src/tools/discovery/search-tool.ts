import Type from "typebox";

import { defineTool } from "../registry.js";

/** Host control tool: Policy/ToolExecutor 校验后由当前 Agent Run 执行实际检索和激活。 */
export const SEARCH_TOOLS_NAME = "searchTools";
export const SEARCH_REQUEST_KIND = "tool_search_request_v1";

export interface ToolSearchRequest {
  readonly query: string;
  readonly limit: number;
}

export function createSearchToolsTool() {
  return defineTool({
    name: SEARCH_TOOLS_NAME,
    description:
      "当现有工具不足以完成任务时，搜索并加载额外的可用工具。" +
      "只描述需要的能力，不要猜测工具名称。" +
      "成功后，下一轮模型调用才会提供新工具的参数 Schema。" +
      "发现工具不代表授权执行。",
    parameters: Type.Object(
      {
        query: Type.String({
          minLength: 1,
          maxLength: 256,
          description: "需要的工具能力，例如查询城市天气",
        }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
      },
      { additionalProperties: false },
    ),
    // 不在全局工具的 execute() 中访问任何 Run 状态，以避免跨会话污染。
    // 此处只做原生 ToolExecutor/Policy 受控校验，Runtime 之后处理检索。
    execute: ({ query, limit }) => ({
      kind: SEARCH_REQUEST_KIND,
      query,
      limit: limit ?? 3,
    }),
  });
}

/** 只解析成功的、格式正确的 searchTools ToolResult；绝不从其他 ToolResult 激活工具。 */
export function parseToolSearchRequest(content: string): ToolSearchRequest | null {
  try {
    const envelope: unknown = JSON.parse(content);
    if (
      typeof envelope !== "object" ||
      envelope === null ||
      !("ok" in envelope) ||
      envelope.ok !== true ||
      !("data" in envelope)
    )
      return null;
    const data: unknown = envelope.data;
    if (
      typeof data !== "object" ||
      data === null ||
      !("kind" in data) ||
      data.kind !== SEARCH_REQUEST_KIND ||
      !("query" in data) ||
      !("limit" in data)
    )
      return null;
    if (typeof data.query !== "string" || !data.query.trim() || data.query.length > 256)
      return null;
    if (
      typeof data.limit !== "number" ||
      !Number.isSafeInteger(data.limit) ||
      data.limit < 1 ||
      data.limit > 5
    )
      return null;
    return { query: data.query, limit: data.limit };
  } catch {
    return null;
  }
}
