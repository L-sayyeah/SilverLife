import type Type from "typebox";

export type McpTransportConfig =
  | {
      readonly kind: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly cwd?: string;
    }
  | {
      readonly kind: "http";
      readonly url: string;

      // 环境变量名称，而不是令牌本身
      readonly tokenEnv?: string;

      // 仅允许本机开发环境使用 http
      readonly allowInsecureLoopback?: boolean;
    };

export interface McpServerConfig {
  readonly id: string;
  readonly transport: McpTransportConfig;
  /** 可信应用显式启用：只移除合法 JSON 字符串外的格式空白。 */
  readonly compactJsonText?: boolean;
  readonly textProjection?: "amap-route-v1";
  /** 本地批准的最终文本上限；省略时使用默认值，不来自远端工具元数据。 */
  readonly maxTextChars?: number;

  // 由可信应用配置决定允许使用哪些工具
  readonly tools: readonly {
    readonly remoteName: string;
    readonly description: string;
    readonly effect: "read" | "write";
  }[];
}

export interface McpRemoteTool {
  readonly name: string;
  readonly inputSchema: unknown;
}

export interface McpRemoteResult {
  readonly isError: boolean;
  readonly content: readonly {
    readonly type: string;
    readonly text?: string;
  }[];
}

export interface McpPeer {
  listTools(): Promise<readonly McpRemoteTool[]>;

  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpRemoteResult>;

  close(): Promise<void>;
}

export type McpConnector = (config: McpServerConfig) => Promise<McpPeer>;

export interface DiscoveredMcpTool {
  readonly serverId: string;
  readonly remoteName: string;
  readonly localName: string;
  readonly description: string;
  readonly effect: "read" | "write";
  readonly parameters: ReturnType<typeof Type.Object>;
  readonly compactJsonText?: boolean;
  readonly textProjection?: "amap-route-v1";
  readonly maxTextChars?: number;
}

export interface McpConnectionReport {
  readonly serverId: string;
  readonly status: "ready" | "failed";
  readonly toolCount: number;
  readonly errorCode?: string;
  readonly failureStage?: "connect" | "discovery" | "validation";
  readonly reasonCode?:
    | "MCP_CONNECTION_TIMEOUT"
    | "MCP_CONNECTION_REFUSED"
    | "MCP_DNS_FAILED"
    | "MCP_TRANSPORT_FAILED"
    | "MCP_TOOL_VALIDATION_FAILED";
}
