import { createHash } from "node:crypto";

import { toToolParameters } from "./schema.ts";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";
import { raceWithAbort } from "../agent/abort.ts";

import type {
  DiscoveredMcpTool,
  McpConnectionReport,
  McpConnector,
  McpPeer,
  McpRemoteResult,
  McpServerConfig,
} from "./types.ts";

/** Classify only fixed transport codes, discarding messages, URLs and credentials. */
function connectionReason(error: unknown): NonNullable<McpConnectionReport["reasonCode"]> {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const code = "code" in current ? current.code : undefined;
    if (
      ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT", "ERR_MCP_REQUEST_TIMEOUT"].includes(String(code)) ||
      (current instanceof Error && current.name === "TimeoutError")
    )
      return "MCP_CONNECTION_TIMEOUT";
    if (code === "ECONNREFUSED") return "MCP_CONNECTION_REFUSED";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "MCP_DNS_FAILED";
    current = "cause" in current ? current.cause : undefined;
  }
  return "MCP_TRANSPORT_FAILED";
}

function localToolName(serverId: string, remoteName: string): string {
  const normalized = remoteName.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 23);

  const digest = createHash("sha256")
    .update(JSON.stringify([serverId, remoteName]))
    .digest("hex")
    .slice(0, 8);

  return `mcp_${serverId}_` + `${normalized || "tool"}_${digest}`;
}

export class McpManager {
  private readonly connections = new Map<string, McpPeer>();

  private readonly toolsByLocalName = new Map<string, DiscoveredMcpTool>();

  private initialized = false;
  private closed = false;
  private readonly lifetime = new AbortController();

  private readonly closeTimeoutMs: number;

  constructor(
    private readonly connectPeer: McpConnector,
    options: { closeTimeoutMs?: number } = {},
  ) {
    this.closeTimeoutMs = options.closeTimeoutMs ?? 3000;
    if (
      !Number.isSafeInteger(this.closeTimeoutMs) ||
      this.closeTimeoutMs < 1 ||
      this.closeTimeoutMs > 30_000
    )
      throw new Error("Invalid MCP close timeout");
  }

  private async closePeer(peer: McpPeer): Promise<void> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.closeTimeoutMs);
    try {
      await raceWithAbort(
        Promise.resolve().then(() => peer.close()),
        deadline.signal,
      );
    } catch {
      /* 清理故障不得使初始化或退出永久挂起。 */
    } finally {
      clearTimeout(timer);
    }
  }

  async connectAll(configs: readonly McpServerConfig[]): Promise<McpConnectionReport[]> {
    if (this.initialized || this.closed) {
      throw new Error("MCP catalog is frozen");
    }

    const serverIds = new Set<string>();

    // 先校验配置，再启动外部进程
    for (const config of configs) {
      if (!/^[a-z][a-z0-9_]{0,19}$/.test(config.id) || serverIds.has(config.id)) {
        throw new Error("Invalid or duplicate MCP server ID");
      }

      serverIds.add(config.id);

      if (config.compactJsonText !== undefined && typeof config.compactJsonText !== "boolean") {
        throw new Error("Invalid MCP JSON text configuration");
      }
      if (config.textProjection !== undefined && config.textProjection !== "amap-route-v1")
        throw new Error("Invalid MCP text projection");
      if (
        config.maxTextChars !== undefined &&
        (!Number.isSafeInteger(config.maxTextChars) ||
          config.maxTextChars < 1 ||
          config.maxTextChars > DEFAULT_CONTENT_LIMITS.mcpJsonInputChars)
      )
        throw new Error("Invalid MCP text budget");

      const transport = config.transport;

      if (transport.kind === "stdio") {
        if (
          !transport.command.trim() ||
          !Array.isArray(transport.args) ||
          !transport.args.every((arg) => typeof arg === "string")
        ) {
          throw new Error("Invalid stdio MCP configuration");
        }
      } else if (transport.kind === "http") {
        if (!transport.url.trim()) {
          throw new Error("Invalid HTTP MCP configuration");
        }

        // URL 的 HTTPS、安全配置和 Token 检查
        // 仍然由 client.ts 负责。
      } else {
        throw new Error("Unsupported MCP transport");
      }
    }

    this.initialized = true;

    const reports: McpConnectionReport[] = [];

    for (const config of configs) {
      let peer: McpPeer | undefined;
      let failureStage: NonNullable<McpConnectionReport["failureStage"]> = "connect";

      try {
        peer = await this.connectPeer(config);
        if (this.closed) throw new Error("MCP_MANAGER_CLOSED");

        // MCP 工具发现
        failureStage = "discovery";
        const remoteTools = await peer.listTools();
        if (this.closed) throw new Error("MCP_MANAGER_CLOSED");

        failureStage = "validation";
        if (remoteTools.length > 256) {
          throw new Error("Too many MCP tools");
        }

        const remoteMap = new Map(remoteTools.map((tool) => [tool.name, tool]));

        if (remoteMap.size !== remoteTools.length) {
          throw new Error("Duplicate remote MCP tool names");
        }

        const approvedNames = new Set<string>();

        const entries: DiscoveredMcpTool[] = [];

        for (const rule of config.tools) {
          if (approvedNames.has(rule.remoteName)) {
            throw new Error("Duplicate MCP tool approval");
          }

          approvedNames.add(rule.remoteName);

          if (!rule.description.trim() || rule.description.length > 240) {
            throw new Error("Invalid approved tool description");
          }

          if (rule.effect !== "read" && rule.effect !== "write") {
            throw new Error("Invalid MCP tool effect");
          }

          const remoteTool = remoteMap.get(rule.remoteName);

          if (!remoteTool) {
            throw new Error("Approved MCP tool not found");
          }

          const localName = localToolName(config.id, rule.remoteName);

          if (
            this.toolsByLocalName.has(localName) ||
            entries.some((entry) => entry.localName === localName)
          ) {
            throw new Error("MCP local tool name collision");
          }

          const parameters = toToolParameters(remoteTool.inputSchema);

          entries.push({
            serverId: config.id,
            remoteName: rule.remoteName,
            localName,
            description: rule.description.trim(),
            effect: rule.effect,
            parameters,
            ...(config.compactJsonText ? { compactJsonText: true } : {}),
            ...(config.textProjection ? { textProjection: config.textProjection } : {}),
            ...(config.maxTextChars === undefined ? {} : { maxTextChars: config.maxTextChars }),
          });
        }

        // 该 Server 的全部批准工具验证成功后
        // 才正式提交，防止半注册。
        this.connections.set(config.id, peer);

        for (const entry of entries) {
          this.toolsByLocalName.set(entry.localName, entry);
        }

        reports.push({
          serverId: config.id,
          status: "ready",
          toolCount: entries.length,
        });
      } catch (error) {
        if (peer) await this.closePeer(peer);

        reports.push({
          serverId: config.id,
          status: "failed",
          toolCount: 0,
          errorCode: "MCP_CONNECT_OR_DISCOVERY_FAILED",
          failureStage,
          reasonCode:
            failureStage === "validation" ? "MCP_TOOL_VALIDATION_FAILED" : connectionReason(error),
        });
      }
    }

    return reports;
  }

  listTools(): DiscoveredMcpTool[] {
    return [...this.toolsByLocalName.values()];
  }

  /**
   * 只供 MCPToolAdapter 调用。
   * Agent/Workflow 不应直接使用本方法，
   * 它们必须先经过 ToolExecutor。
   */
  async callTool(
    localName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<McpRemoteResult> {
    if (this.closed) {
      throw new Error("MCP_MANAGER_CLOSED");
    }

    const tool = this.toolsByLocalName.get(localName);

    if (!tool) {
      throw new Error("MCP_TOOL_NOT_APPROVED");
    }

    const peer = this.connections.get(tool.serverId);

    if (!peer) {
      throw new Error("MCP_SERVER_UNAVAILABLE");
    }

    if (signal?.aborted) {
      throw new Error("MCP_CALL_CANCELLED");
    }

    const combined = signal
      ? AbortSignal.any([signal, this.lifetime.signal])
      : this.lifetime.signal;
    const result = await raceWithAbort(peer.callTool(tool.remoteName, args, combined), combined);
    if (this.closed || combined.aborted) throw new Error("MCP_CALL_CANCELLED");
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;

    this.closed = true;
    this.lifetime.abort();

    const peers = [...this.connections.values()];

    this.connections.clear();
    this.toolsByLocalName.clear();

    await Promise.allSettled(peers.map((peer) => this.closePeer(peer)));
  }
}
