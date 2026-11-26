import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";

// 真实 SDK + 本地 HTTP，副作用仅为测试进程的内存计数器，不访问外部服务。
describe("MCP HTTP SDK failure safety", () => {
  it.each(["http500", "disconnect"])(
    "never resends an uncertain write after %s",
    async (mode) => {
      let calls = 0;
      const server = createServer(async (request, response) => {
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const rpc = JSON.parse(body);
        const reply = (result: unknown) => {
          response
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        };
        if (rpc.method === "initialize")
          reply({
            protocolVersion: rpc.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "local-safety-fixture", version: "1.0.0" },
          });
        else if (rpc.method === "notifications/initialized") response.writeHead(202).end();
        else if (rpc.method === "tools/list")
          reply({
            tools: [
              {
                name: "write_remote",
                description: "Fixture write",
                inputSchema: {
                  type: "object",
                  properties: { value: { type: "integer" } },
                  required: ["value"],
                  additionalProperties: false,
                },
              },
            ],
          });
        else if (rpc.method === "tools/call") {
          calls++;
          if (mode === "disconnect") request.socket.destroy();
          else
            response
              .writeHead(500, { "Content-Type": "text/plain" })
              .end("private-upstream-detail");
        } else
          response.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32601, message: "Method not found" },
            }),
          );
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Fixture address unavailable");
      let mcp: Awaited<ReturnType<typeof attachMcpToHarness>> | undefined;
      try {
        const registry = new ToolRegistry();
        mcp = await attachMcpToHarness({
          registry,
          servers: [
            {
              id: "loopback",
              transport: {
                kind: "http",
                url: `http://127.0.0.1:${address.port}/mcp`,
                allowInsecureLoopback: true,
              },
              tools: [
                {
                  remoteName: "write_remote",
                  description: "Trusted local fixture",
                  effect: "write",
                },
              ],
            },
          ],
        });
        const executor = new ToolExecutor(registry, {
          policyEngine: new PolicyEngine(mcp.policyRules),
          approvalHandler: async () => true,
        });
        const call = { id: "first", name: mcp.tools[0]!.localName, argumentsJson: '{"value":1}' };
        const first = JSON.parse((await executor.execute(call)).content);
        expect(first).toMatchObject({
          ok: false,
          executionStatus: "unknown",
          retryable: false,
          error: { code: "MCP_CALL_FAILED" },
        });
        const retry = JSON.parse((await executor.execute({ ...call, id: "second" })).content);
        expect(retry.error.code).toBe("TOOL_WRITE_OUTCOME_UNKNOWN");
        expect(calls).toBe(1);
        expect(JSON.stringify(first)).not.toContain("private-upstream-detail");
      } finally {
        await mcp?.close();
        const closed = new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        server.closeAllConnections();
        await closed;
      }
    },
    10_000,
  );
});
