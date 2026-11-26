import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import type { McpConnector, McpRemoteResult } from "./types.ts";
import { raceWithAbort } from "../agent/abort.ts";

function validateHttpUrl(raw: string, allowLoopback = false): URL {
  const url = new URL(raw);

  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

  if (url.protocol !== "https:" && !(allowLoopback && loopback && url.protocol === "http:")) {
    throw new Error("MCP_HTTP_HTTPS_REQUIRED");
  }

  if (url.username || url.password || url.hash) {
    throw new Error("MCP_HTTP_URL_INVALID");
  }

  return url;
}

export const connectMcp: McpConnector = async (config) => {
  const client = new Client({
    name: "silverlife",
    version: "0.1.0",
  });

  let httpTransport: StreamableHTTPClientTransport | undefined;

  const transport =
    config.transport.kind === "stdio"
      ? new StdioClientTransport({
          command: config.transport.command,
          args: [...config.transport.args],
          ...(config.transport.cwd ? { cwd: config.transport.cwd } : {}),
          stderr: "pipe",
        })
      : (() => {
          const url = validateHttpUrl(config.transport.url, config.transport.allowInsecureLoopback);

          const headers: Record<string, string> = {};

          if (config.transport.tokenEnv) {
            const envName = config.transport.tokenEnv;

            if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(envName)) {
              throw new Error("MCP_TOKEN_ENV_INVALID");
            }

            const token = process.env[envName];

            if (!token) {
              throw new Error("MCP_TOKEN_MISSING");
            }

            headers.Authorization = `Bearer ${token}`;
          }

          httpTransport = new StreamableHTTPClientTransport(url, {
            requestInit: {
              headers,
              redirect: "error",
            },
          });

          return httpTransport;
        })();

  try {
    await client.connect(transport, {
      timeout: 15_000,
    });
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }

  let closed = false;

  return {
    async listTools() {
      if (closed) {
        throw new Error("MCP_CONNECTION_CLOSED");
      }

      const { tools } = await client.listTools(undefined, { timeout: 10_000 });

      return tools.map((tool) => ({
        name: tool.name,
        inputSchema: tool.inputSchema,
      }));
    },

    async callTool(name, args, signal): Promise<McpRemoteResult> {
      if (closed) {
        throw new Error("MCP_CONNECTION_CLOSED");
      }

      if (signal?.aborted) {
        throw new Error("MCP_CALL_CANCELLED");
      }

      const result = await client.callTool(
        {
          name,
          arguments: args,
        },
        {
          signal,
          timeout: 15_000,
          maxTotalTimeout: 20_000,
        },
      );

      if (
        !("content" in result) ||
        !Array.isArray(result.content) ||
        (result.isError !== undefined && typeof result.isError !== "boolean")
      ) {
        throw new Error("MCP_UNSUPPORTED_ASYNC_RESULT");
      }

      return {
        isError: result.isError === true,
        content: result.content.map((block) =>
          block.type === "text"
            ? {
                type: "text",
                text: block.text,
              }
            : {
                type: block.type,
              },
        ),
      };
    },

    async close() {
      if (closed) return;
      closed = true;

      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 2000);
      try {
        if (httpTransport) await raceWithAbort(httpTransport.terminateSession(), deadline.signal);
      } catch {
        // 清理远程 Session 失败不妨碍本地关闭
      } finally {
        clearTimeout(timer);
        await client.close();
      }
    },
  };
};
