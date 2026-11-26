import Type from "typebox";

import { describe, expect, it, vi } from "vitest";

import { ToolRegistry } from "../src/tools/registry.ts";

import { ToolExecutor } from "../src/tools/executor.ts";

import { PolicyEngine } from "../src/policy/engine.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";
import type { ModelResponse } from "../src/agent/types.ts";
import type { AgentTraceEvent } from "../src/agent/trace.ts";

import { WorkflowRunner } from "../src/workflow/runner.ts";

import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { createSearchToolsTool } from "../src/tools/discovery/search-tool.ts";

import type { McpPeer, McpServerConfig } from "../src/mcp/types.ts";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";
import { amapRemoteTools } from "./helpers/amap-catalog.ts";

// 合成公交响应，只验证较大 JSON 和中文经过各层后保持完整，不表示真实路线。
const largeTransitText = JSON.stringify({
  route: {
    transits: Array.from({ length: 6 }, (_, plan) => ({
      duration: "3600",
      walking_distance: "800",
      segments: Array.from({ length: 16 }, (_, segment) => ({
        walking: {
          distance: "250",
          steps: [
            {
              instruction: "沿“演示路”步行，在指定站点换乘。",
              polyline: "116.397428,39.90923;".repeat(8),
            },
          ],
        },
        bus: {
          buslines: [
            {
              name: `演示线路 ${plan}-${segment}`,
              departure_stop: { name: "演示起点" },
              arrival_stop: { name: "演示终点" },
            },
          ],
        },
      })),
    })),
  },
});

const schema = {
  type: "object",
  properties: {
    message: {
      type: "string",
    },
  },
  required: ["message"],
  additionalProperties: false,
};

const config: McpServerConfig = {
  id: "test",
  transport: {
    kind: "stdio",
    command: "fake-mcp",
    args: [],
  },
  tools: [
    {
      remoteName: "echo",
      description: "回显消息",
      effect: "read",
    },
    {
      remoteName: "delete_note",
      description: "删除便签",
      effect: "write",
    },
    {
      remoteName: "fail",
      description: "模拟远程错误",
      effect: "read",
    },
    {
      remoteName: "huge",
      description: "模拟过大输出",
      effect: "read",
    },
  ],
};

async function createFixture() {
  const callTool = vi.fn(
    async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
      if (signal?.aborted) {
        throw new Error("CANCELLED");
      }

      if (name === "fail") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Remote tool failed",
            },
          ],
        };
      }

      if (name === "huge") {
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: "A".repeat(DEFAULT_CONTENT_LIMITS.mcpTextChars + 1),
            },
          ],
        };
      }

      return {
        isError: false,
        content: [
          {
            type: "text",
            text: String(args.message ?? "deleted"),
          },
        ],
      };
    },
  );

  const close = vi.fn(async () => undefined);

  const peer: McpPeer = {
    async listTools() {
      return config.tools.map((tool) => ({
        name: tool.remoteName,
        inputSchema:
          tool.remoteName === "delete_note"
            ? {
                type: "object",
                properties: {},
                additionalProperties: false,
              }
            : schema,
      }));
    },

    callTool,
    close,
  };

  const registry = new ToolRegistry();

  const mcp = await attachMcpToHarness({
    registry,
    servers: [config],
    connector: async () => peer,
  });

  const policyEngine = new PolicyEngine(mcp.policyRules);

  const executor = new ToolExecutor(registry, { policyEngine });

  function toolName(remoteName: string) {
    const tool = mcp.tools.find((entry) => entry.remoteName === remoteName);

    if (!tool) {
      throw new Error("Test tool missing");
    }

    return tool.localName;
  }

  return {
    registry,
    mcp,
    executor,
    policyEngine,
    callTool,
    close,
    toolName,
  };
}

describe("MCP Harness integration", () => {
  it("finishes a multi-stage walking query beyond the old model, tool, search and exposure limits", async () => {
    // Schema 来自目录快照，坐标、POI 和路线响应为离线合成数据。
    const remoteNames = [
      "maps_direction_walking",
      "maps_direction_driving",
      "maps_direction_transit_integrated",
      "maps_geo",
      "maps_text_search",
      "maps_around_search",
    ];
    const registry = new ToolRegistry();
    const callTool = vi.fn(async (name: string) => ({
      isError: false,
      content: [
        { type: "text", text: JSON.stringify({ source: "synthetic", tool: name, result: "ok" }) },
      ],
    }));
    const mcp = await attachMcpToHarness({
      registry,
      servers: [
        {
          ...config,
          id: "amap",
          tools: remoteNames.map((remoteName) => ({
            remoteName,
            description: `演示 ${remoteName}`,
            effect: "read",
          })),
        },
      ],
      connector: async () => ({
        listTools: async () => amapRemoteTools.filter((tool) => remoteNames.includes(tool.name)),
        callTool,
        close: async () => {},
      }),
    });
    registry.register(createSearchToolsTool());
    const name = (remoteName: string) =>
      mcp.tools.find((tool) => tool.remoteName === remoteName)!.localName;
    const call = (id: string, remoteName: string, args: unknown) => ({
      id,
      name: name(remoteName),
      argumentsJson: JSON.stringify(args),
    });
    const search = (query: string) => ({
      type: "tool_calls" as const,
      calls: [{ id: query, name: "searchTools", argumentsJson: JSON.stringify({ query }) }],
    });
    const responses: ModelResponse[] = [
      search("步行路线"),
      search("地址解析"),
      {
        type: "tool_calls",
        calls: [
          call("start", "maps_geo", { address: "北京站", city: "北京市" }),
          call("end", "maps_geo", { address: "故宫", city: "北京市" }),
        ],
      },
      search("入口检索"),
      {
        type: "tool_calls",
        calls: [
          call("station-exit", "maps_text_search", { keywords: "北京站出入口", city: "北京市" }),
          call("palace-entry", "maps_around_search", {
            keywords: "入口",
            location: "116.397,39.917",
          }),
        ],
      },
      {
        type: "tool_calls",
        calls: [
          call("walk-a", "maps_direction_walking", {
            origin: "116.427,39.903",
            destination: "116.397,39.917",
          }),
          call("walk-b", "maps_direction_walking", {
            origin: "116.428,39.904",
            destination: "116.397,39.917",
          }),
        ],
      },
      { type: "final", content: "完成演示步行路线比较" },
    ];
    let round = 0;
    const events: AgentTraceEvent[] = [];
    const discover = vi.fn(async (query: string) =>
      (query === "步行路线"
        ? remoteNames.slice(0, 3)
        : query === "地址解析"
          ? ["maps_geo"]
          : remoteNames.slice(4)
      ).map(name),
    );
    try {
      const result = await new AgentRuntime(
        {
          async generate(messages, tools) {
            expect(
              messages
                .filter((message) => message.role === "tool")
                .every((message) => JSON.parse(message.content).ok === true),
            ).toBe(true);
            const response = responses[round++];
            if (response.type === "tool_calls") {
              for (const requested of response.calls)
                expect(tools.some((tool) => tool.name === requested.name)).toBe(true);
            }
            return response;
          },
        },
        registry,
        {
          policyEngine: new PolicyEngine([
            ...mcp.policyRules,
            { toolName: "searchTools", effect: "read" },
          ]),
          toolExposure: { discovery: { discover }, agenticSearch: { maxInitialTools: 0 } },
          onEvent: (event) => events.push(event),
        },
      ).run("起点北京站，终点故宫，规划步行路线");
      expect(result.status).toBe("completed");
      expect(result.modelCalls).toBe(7);
      expect(result.toolCalls).toBe(9);
      expect(discover).toHaveBeenCalledTimes(3);
      expect(callTool).toHaveBeenCalledTimes(6);
      expect(events.find((event) => event.type === "run_started")).toMatchObject({
        maxModelCalls: 16,
        maxToolCalls: 32,
      });
    } finally {
      await mcp.close();
    }
  });

  it("preserves a large transit response through tool discovery, MCP and runtime context", async () => {
    const remoteName = "maps_direction_transit_integrated";
    const remoteTool = amapRemoteTools.find((tool) => tool.name === remoteName)!;
    const registry = new ToolRegistry();
    const callTool = vi.fn(async () => ({
      isError: false,
      content: [{ type: "text", text: largeTransitText }],
    }));
    const mcp = await attachMcpToHarness({
      registry,
      servers: [
        {
          ...config,
          id: "amap",
          tools: [{ remoteName, description: "演示公交路线规划", effect: "read" }],
        },
      ],
      connector: async () => ({
        listTools: async () => [remoteTool],
        callTool,
        close: async () => {},
      }),
    });
    registry.register(createSearchToolsTool());
    const localName = mcp.tools[0].localName;
    const args = {
      origin: "116.397428,39.90923",
      destination: "116.481028,39.989643",
      city: "北京市",
      cityd: "北京市",
    };
    let rounds = 0;
    try {
      expect(largeTransitText.length).toBeGreaterThan(30_000);
      expect(largeTransitText.length).toBeLessThan(DEFAULT_CONTENT_LIMITS.mcpTextChars);
      const agent = new AgentRuntime(
        {
          async generate(messages, tools) {
            if (++rounds === 1) {
              expect(tools.map((tool) => tool.name)).toEqual(["searchTools"]);
              return {
                type: "tool_calls",
                calls: [{ id: "find", name: "searchTools", argumentsJson: '{"query":"公交"}' }],
              };
            }
            if (rounds === 2) {
              expect(tools.some((tool) => tool.name === localName)).toBe(true);
              return {
                type: "tool_calls",
                calls: [{ id: "transit", name: localName, argumentsJson: JSON.stringify(args) }],
              };
            }
            const message = messages.find(
              (message) => message.role === "tool" && message.toolCallId === "transit",
            );
            expect(JSON.parse(message!.content!)).toEqual({
              ok: true,
              data: {
                source: "mcp",
                serverId: "amap",
                toolName: remoteName,
                text: largeTransitText,
              },
            });
            return { type: "final", content: "已读取完整演示公交结果" };
          },
        },
        registry,
        {
          policyEngine: new PolicyEngine([
            ...mcp.policyRules,
            { toolName: "searchTools", effect: "read" },
          ]),
          toolExposure: {
            discovery: { discover: async () => [localName] },
            maxActiveTools: 2,
            agenticSearch: { maxInitialTools: 0 },
          },
        },
      );
      const result = await agent.run("规划北京市内公交路线");
      expect(result.status).toBe("completed");
      expect(result.modelCalls).toBe(3);
      expect(result.toolCalls).toBe(2);
      expect(callTool).toHaveBeenCalledExactlyOnceWith(remoteName, args, expect.any(AbortSignal));
    } finally {
      await mcp.close();
    }
  });

  it("discovers an MCP tool through resident searchTools before declaring and executing it", async () => {
    const f = await createFixture();
    f.registry.register(createSearchToolsTool());
    const echo = f.toolName("echo");
    const seen: string[][] = [];
    let round = 0;
    try {
      const agent = new AgentRuntime(
        {
          async generate(messages, tools) {
            seen.push(tools.map((tool) => tool.name));
            if (++round === 1)
              return {
                type: "tool_calls",
                calls: [
                  {
                    id: "find-echo",
                    name: "searchTools",
                    argumentsJson: '{"query":"回显消息"}',
                  },
                ],
              };
            if (round === 2) {
              expect(tools.find((tool) => tool.name === echo)?.parameters).toMatchObject({
                type: "object",
                required: ["message"],
              });
              return {
                type: "tool_calls",
                calls: [{ id: "echo", name: echo, argumentsJson: '{"message":"hello"}' }],
              };
            }
            const result = messages.find(
              (message) => message.role === "tool" && message.toolCallId === "echo",
            );
            expect(JSON.parse(result!.content!)).toMatchObject({
              ok: true,
              data: { source: "mcp", text: "hello" },
            });
            return { type: "final", content: "hello" };
          },
        },
        f.registry,
        {
          policyEngine: new PolicyEngine([
            ...f.mcp.policyRules,
            { toolName: "searchTools", effect: "read" },
          ]),
          toolExposure: {
            discovery: { discover: async () => [echo] },
            maxActiveTools: 2,
            agenticSearch: { maxInitialTools: 0 },
          },
        },
      );
      const result = await agent.run("回显 hello");
      expect(result.status).toBe("completed");
      expect(seen).toEqual([["searchTools"], [echo, "searchTools"], [echo, "searchTools"]]);
      expect(f.callTool).toHaveBeenCalledExactlyOnceWith(
        "echo",
        { message: "hello" },
        expect.any(AbortSignal),
      );
    } finally {
      await f.mcp.close();
    }
  });

  it("routes a read tool through ToolExecutor", async () => {
    const f = await createFixture();

    try {
      const result = await f.executor.execute({
        id: "call-1",
        name: f.toolName("echo"),
        argumentsJson: JSON.stringify({
          message: "Hello MCP",
        }),
      });

      const payload = JSON.parse(result.content);

      expect(payload.ok).toBe(true);
      expect(payload.data.text).toBe("Hello MCP");

      expect(f.callTool).toHaveBeenCalledTimes(1);
    } finally {
      await f.mcp.close();
    }
  });

  it("blocks write tools without approval", async () => {
    const f = await createFixture();

    try {
      const result = await f.executor.execute({
        id: "write-1",
        name: f.toolName("delete_note"),
        argumentsJson: "{}",
      });

      const payload = JSON.parse(result.content);

      expect(payload.ok).toBe(false);

      // 权限拒绝必须发生在调用 MCP 之前
      expect(f.callTool).not.toHaveBeenCalled();
    } finally {
      await f.mcp.close();
    }
  });

  it("does not accept remote tool errors as success", async () => {
    const f = await createFixture();

    try {
      const result = await f.executor.execute({
        id: "fail-1",
        name: f.toolName("fail"),
        argumentsJson: JSON.stringify({
          message: "test",
        }),
      });

      const payload = JSON.parse(result.content);

      expect(payload).toMatchObject({ ok: false, error: { code: "MCP_REMOTE_TOOL_FAILED" } });

      // 失败时不自动重试
      expect(f.callTool).toHaveBeenCalledTimes(1);
    } finally {
      await f.mcp.close();
    }
  });

  it("rejects oversized MCP tool results", async () => {
    const f = await createFixture();

    try {
      const result = await f.executor.execute({
        id: "huge-1",
        name: f.toolName("huge"),
        argumentsJson: JSON.stringify({
          message: "test",
        }),
      });

      const payload = JSON.parse(result.content);

      expect(payload).toMatchObject({ ok: false, error: { code: "MCP_RESULT_TOO_LARGE" } });
    } finally {
      await f.mcp.close();
    }
  });

  it("fails closed after the MCP manager closes", async () => {
    const f = await createFixture();

    const name = f.toolName("echo");

    await f.mcp.close();

    const result = await f.executor.execute({
      id: "closed-1",
      name,
      argumentsJson: JSON.stringify({
        message: "test",
      }),
    });

    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(false);
    expect(f.callTool).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
  });

  it("allows WorkflowRunner to preserve a large MCP result", async () => {
    const f = await createFixture();

    try {
      const workflow = new WorkflowRunner(
        {
          id: "mcp-probe",
          initialStep: "query",
          stateSchema: Type.Object({
            done: Type.Boolean(),
          }),
          outputSchema: Type.String(),
          createInitialState: () => ({
            done: false,
          }),
          steps: [
            {
              id: "query",
              async run({ state, services }) {
                const result = await services.tools.execute({
                  id: "wf-mcp-1",
                  name: f.toolName("echo"),
                  argumentsJson: JSON.stringify({
                    message: largeTransitText,
                  }),
                });

                const payload = JSON.parse(result.content);

                if (!payload.ok) {
                  return {
                    kind: "fail" as const,
                    state,
                    error: {
                      code: "MCP_TOOL_FAILED",
                      message: "MCP 查询失败",
                    },
                  };
                }

                return {
                  kind: "complete" as const,
                  state: { done: true },
                  output: String(payload.data.text),
                };
              },
            },
          ],
        },
        {
          services: {
            executor: f.executor,
          },
        },
      );

      const snapshot = await workflow.run("执行 MCP 查询", {
        sessionId: "test-session",
      });

      expect(snapshot.status).toBe("completed");
      expect(snapshot.output).toBe(largeTransitText);

      expect(f.callTool).toHaveBeenCalledTimes(1);
    } finally {
      await f.mcp.close();
    }
  });

  it("allows AgentRuntime to call an MCP tool", async () => {
    const f = await createFixture();

    try {
      let modelCall = 0;

      // Fake Provider：这里只验证 Harness 的
      // 原生 Tool Calling 执行链路。
      const provider = {
        async generate() {
          modelCall++;

          if (modelCall === 1) {
            return {
              type: "tool_calls" as const,
              calls: [
                {
                  id: "agent-mcp-1",
                  name: f.toolName("echo"),
                  argumentsJson: JSON.stringify({
                    message: "From Agent",
                  }),
                },
              ],
            };
          }

          return {
            type: "final" as const,
            content: "MCP 查询完成",
          };
        },
      };

      const agent = new AgentRuntime(provider, f.registry, {
        policyEngine: f.policyEngine,
        maxModelCalls: 4,
        maxToolCalls: 3,
      });

      await agent.run("请使用 MCP 工具查询");

      expect(modelCall).toBe(2);

      expect(f.callTool).toHaveBeenCalledTimes(1);

      expect(f.callTool).toHaveBeenCalledWith("echo", { message: "From Agent" }, expect.anything());
    } finally {
      await f.mcp.close();
    }
  });
});
