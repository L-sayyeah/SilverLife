import { Compile } from "typebox/compile";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";

import { defineTool, ToolExecutionError, type ToolRegistry } from "../tools/registry.ts";

import type { McpManager } from "./manager.ts";
import { routeTextProjection } from "../domains/travel/raw-projection.ts";

/** 只移除合法 JSON 的格式空白，保留字符串、转义、数字字面量和所有字段。 */
function compactJsonText(text: string): string {
  try {
    JSON.parse(text);
  } catch {
    return text;
  }
  // 引号内的整个字符串原样保留，包括转义引号和反斜杠。
  // 不用 parse/stringify 重建数据，避免改变大整数等数字字面量。
  return text.replace(/"(?:\\.|[^"\\])*"|[ \t\r\n]+/gu, (token) =>
    token.startsWith('"') ? token : "",
  );
}

/**
 * 把允许的 MCP 工具注册为 SilverLife Tool。
 *
 * 必须在 MCPManager.connectAll() 完成后调用。
 * 实际执行时仍通过原有 ToolExecutor。
 */
export function registerMcpTools(registry: ToolRegistry, manager: McpManager): void {
  const tools = manager.listTools();

  for (const entry of tools) {
    const validator = Compile(entry.parameters);

    registry.register(
      defineTool({
        name: entry.localName,

        description: entry.description,

        parameters: entry.parameters,

        async execute(args, context) {
          // 再做一层输入校验
          if (!validator.Check(args)) {
            throw new ToolExecutionError(
              "MCP_ARGUMENTS_INVALID",
              "MCP arguments failed validation",
            );
          }

          let result;
          try {
            result = await manager.callTool(
              entry.localName,
              args as Record<string, unknown>,
              context.signal,
            );
          } catch {
            throw new ToolExecutionError(
              "MCP_CALL_FAILED",
              "MCP call failed; remote outcome could not be confirmed",
            );
          }

          if (
            !result ||
            typeof result !== "object" ||
            typeof result.isError !== "boolean" ||
            !Array.isArray(result.content) ||
            result.content.some(
              (block) => !block || typeof block !== "object" || typeof block.type !== "string",
            )
          ) {
            throw new ToolExecutionError(
              "MCP_INVALID_RESULT",
              "MCP result has an invalid structure",
            );
          }

          // MCP 协议请求成功，
          // 但远程工具执行失败。
          if (result.isError) {
            throw new ToolExecutionError(
              "MCP_REMOTE_TOOL_FAILED",
              "Remote MCP tool reported an error",
            );
          }

          if (result.content.length === 0) {
            throw new ToolExecutionError(
              "MCP_EMPTY_RESULT",
              "MCP result contains no supported content",
            );
          }

          // MCP-3 第一版只接受文本结果
          if (
            result.content.some((block) => block.type !== "text" || typeof block.text !== "string")
          ) {
            throw new ToolExecutionError(
              "MCP_UNSUPPORTED_CONTENT",
              "MCP result contains unsupported content",
            );
          }

          const rawChars =
            result.content.reduce((sum, block) => sum + (block.text?.length ?? 0), 0) +
            Math.max(0, result.content.length - 1);
          const textLimit = entry.maxTextChars ?? DEFAULT_CONTENT_LIMITS.mcpTextChars;
          const projectRoute =
            entry.textProjection === "amap-route-v1" &&
            entry.remoteName.startsWith("maps_direction_");
          const rawLimit =
            entry.compactJsonText || projectRoute
              ? DEFAULT_CONTENT_LIMITS.mcpJsonInputChars
              : textLimit;
          if (rawChars > rawLimit) {
            throw new ToolExecutionError(
              "MCP_RESULT_TOO_LARGE",
              "MCP text result exceeded its character budget",
            );
          }

          let text = result.content.map((block) => block.text).join("\n");
          if (projectRoute) {
            try {
              text = routeTextProjection(text);
            } catch {
              throw new ToolExecutionError(
                "MCP_INVALID_RESULT",
                "Route result could not be projected",
              );
            }
          }
          if (entry.compactJsonText) text = compactJsonText(text);

          if (text.length > textLimit) {
            throw new ToolExecutionError(
              "MCP_RESULT_TOO_LARGE",
              "MCP text result exceeded its character budget",
            );
          }

          return {
            source: "mcp" as const,
            serverId: entry.serverId,
            toolName: entry.remoteName,
            text,
          };
        },
      }),
    );
  }
}
