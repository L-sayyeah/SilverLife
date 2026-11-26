import { describe, it, expect, vi } from "vitest";
import { McpManager } from "../src/mcp/manager.ts";
import { attachMcpToHarness, McpDiscoveryError } from "../src/mcp/harness.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { startupFailureDetails } from "../src/app/startup-errors.ts";
import { mcpServiceWarnings } from "../src/app/startup-errors.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { imageUpload } from "./helpers/image-fixture.ts";
import { decodeImageUploads } from "../src/memory/image-input.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import type { McpServerConfig } from "../src/mcp/types.ts";

const config = (id: string): McpServerConfig => ({
  id,
  transport: { kind: "stdio", command: "synthetic", args: [] },
  tools: [{ remoteName: "echo", description: "Synthetic echo", effect: "read" }],
});
const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };

describe("startup failures identify the service without leaking transport details", () => {
  it("partial startup quarantines the entire server when a later approved tool has an unsupported schema", async () => {
    const registry = new ToolRegistry();
    const bad = {
      ...config("howtocook"),
      tools: [
        ...config("howtocook").tools,
        {
          remoteName: "unsafe_schema",
          description: "Unsupported synthetic tool",
          effect: "read" as const,
        },
      ],
    };
    const mcp = await attachMcpToHarness({
      registry,
      allowPartial: true,
      servers: [config("amap"), bad],
      connector: async (c) => ({
        listTools: async () => [
          { name: "echo", inputSchema: schema },
          ...(c.id === "howtocook"
            ? [{ name: "unsafe_schema", inputSchema: { type: "object", oneOf: [] } }]
            : []),
        ],
        callTool: async () => ({ isError: false, content: [] }),
        close: async () => {},
      }),
    });
    try {
      expect(mcp.reports[1]).toMatchObject({
        status: "failed",
        failureStage: "validation",
        reasonCode: "MCP_TOOL_VALIDATION_FAILED",
      });
      expect(mcp.tools.map((t) => t.serverId)).toEqual(["amap"]);
      expect(registry.listSpecs().map((t) => t.name)).toEqual(mcp.tools.map((t) => t.localName));
      expect(mcp.policyRules.map((t) => t.toolName)).toEqual(mcp.tools.map((t) => t.localName));
    } finally {
      await mcp.close();
    }
  });
  it("opt-in partial startup exposes only validated healthy tools through Policy and Executor", async () => {
    const registry = new ToolRegistry(),
      callTool = vi.fn(async () => ({
        isError: false,
        content: [{ type: "text", text: "synthetic healthy result" }],
      }));
    const mcp = await attachMcpToHarness({
      registry,
      allowPartial: true,
      servers: [config("amap"), config("howtocook")],
      connector: async (c) => {
        if (c.id === "howtocook")
          throw new TypeError("PRIVATE", {
            cause: Object.assign(new Error("PRIVATE"), { code: "ETIMEDOUT" }),
          });
        return {
          listTools: async () => [{ name: "echo", inputSchema: schema }],
          callTool,
          close: async () => {},
        };
      },
    });
    try {
      expect(mcp.tools).toHaveLength(1);
      expect(mcp.tools[0]!.serverId).toBe("amap");
      expect(mcp.policyRules.map((x) => x.toolName)).toEqual(mcp.tools.map((x) => x.localName));
      const executor = new ToolExecutor(registry, {
        policyEngine: new PolicyEngine(mcp.policyRules),
      });
      const result = await executor.execute({
        id: "healthy",
        name: mcp.tools[0]!.localName,
        argumentsJson: '{"text":"hello"}',
      });
      expect(result.content).toContain("synthetic healthy result");
      expect(callTool).toHaveBeenCalledOnce();
      expect(mcpServiceWarnings(mcp.reports)[0]).toContain("食谱查询暂不可用");
    } finally {
      await mcp.close();
    }
  });

  it("partial Runtime keeps conversation and images working without substituting fake recipes", async () => {
    const image = imageUpload();
    let receivedImage = false;
    const factory = await prepareRuntimeFactory({
      offline: true,
      demoReminders: false,
      allowPartialMcp: true,
      provider: {
        async generate(messages, tools, options) {
          expect(
            tools.some((t) => ["searchRecipes", "findRecipes", "planMeals"].includes(t.name)),
          ).toBe(false);
          expect(messages[0]!.content).toContain("食谱查询服务不可用");
          const user = [...messages].reverse().find((m) => m.role === "user");
          if (user?.images?.length) {
            receivedImage = true;
            expect(await options!.resolveImage!(user.images[0]!)).toBe(image.dataUrl);
          }
          return { type: "final", content: "synthetic healthy chat" };
        },
      },
      mcpSetup: async (registry, options) =>
        attachMcpToHarness({
          registry,
          allowPartial: options?.allowPartial,
          servers: [config("howtocook")],
          connector: async () => {
            throw new Error("PRIVATE");
          },
        }),
    });
    try {
      expect(factory.mcpReports[0]!.status).toBe("failed");
      const session = factory.createSession("startup-test");
      expect((await session.handle("hello")).status).toBe("completed");
      expect(
        (
          await session.handle("photo", {
            images: [decodeImageUploads([image])[0]!.image],
            resolveImage: async () => image.dataUrl,
          })
        ).status,
      ).toBe("completed");
      expect(receivedImage).toBe(true);
    } finally {
      await factory.close();
    }
  });
  it("strict startup closes healthy peers and registers nothing when another service fails", async () => {
    const close = vi.fn(async () => {}),
      registry = new ToolRegistry();
    let failure: unknown;
    try {
      await attachMcpToHarness({
        registry,
        servers: [config("amap"), config("howtocook")],
        connector: async (c) => {
          if (c.id === "howtocook")
            throw new TypeError("https://private.invalid/?token=PRIVATE", {
              cause: Object.assign(new Error("PRIVATE"), { code: "ECONNREFUSED" }),
            });
          return {
            listTools: async () => [{ name: "echo", inputSchema: schema }],
            callTool: async () => ({ isError: false, content: [] }),
            close,
          };
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(McpDiscoveryError);
    expect((failure as McpDiscoveryError).reports[1]).toMatchObject({
      serverId: "howtocook",
      status: "failed",
      failureStage: "connect",
      reasonCode: "MCP_CONNECTION_REFUSED",
    });
    expect(close).toHaveBeenCalledOnce();
    expect(registry.listSpecs()).toHaveLength(0);
    const info = startupFailureDetails(failure);
    expect(info.consoleMessage).toContain("howtocook：连接阶段，连接被拒绝");
    expect(info.userMessage).toContain("食谱查询");
    expect(JSON.stringify(failure) + JSON.stringify(info)).not.toMatch(
      /PRIVATE|private\.invalid|token=/u,
    );
  });

  it.each([
    ["UND_ERR_CONNECT_TIMEOUT", "MCP_CONNECTION_TIMEOUT"],
    ["ETIMEDOUT", "MCP_CONNECTION_TIMEOUT"],
    ["ECONNREFUSED", "MCP_CONNECTION_REFUSED"],
    ["ENOTFOUND", "MCP_DNS_FAILED"],
    ["EAI_AGAIN", "MCP_DNS_FAILED"],
  ])("classifies %s using nested fixed error codes", async (code, reasonCode) => {
    const manager = new McpManager(async () => {
      throw new TypeError("PRIVATE", { cause: Object.assign(new Error("PRIVATE"), { code }) });
    });
    try {
      expect((await manager.connectAll([config("howtocook")]))[0]).toMatchObject({
        failureStage: "connect",
        reasonCode,
      });
    } finally {
      await manager.close();
    }
  });

  it("separates discovery from schema validation failures and excludes failed tools", async () => {
    const manager = new McpManager(async (c) => ({
      listTools: async () => {
        if (c.id === "discover") throw new Error("PRIVATE");
        return [{ name: "echo", inputSchema: { type: "object", oneOf: [] } }];
      },
      callTool: async () => ({ isError: false, content: [] }),
      close: async () => {},
    }));
    try {
      const reports = await manager.connectAll([config("discover"), config("schema")]);
      expect(reports[0]).toMatchObject({
        failureStage: "discovery",
        reasonCode: "MCP_TRANSPORT_FAILED",
      });
      expect(reports[1]).toMatchObject({
        failureStage: "validation",
        reasonCode: "MCP_TOOL_VALIDATION_FAILED",
      });
      expect(manager.listTools()).toHaveLength(0);
    } finally {
      await manager.close();
    }
  });

  it("uses fixed local copy for embedding and unknown exceptions", () => {
    expect(
      startupFailureDetails(
        new Error("工具向量索引初始化失败，请检查 Embedding 配置、模型权限和网络"),
      ).code,
    ).toBe("EMBEDDING_INITIALIZATION_FAILED");
    expect(
      JSON.stringify(startupFailureDetails(new Error("PRIVATE https://private.invalid sk-secret"))),
    ).not.toContain("PRIVATE");
  });
});
