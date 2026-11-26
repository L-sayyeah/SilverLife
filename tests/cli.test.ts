import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentRunResult } from "../src/agent/runtime.ts";
import type { ModelResponse } from "../src/agent/types.ts";
import { createContextState } from "../src/agent/context-state.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { recipeProvider } from "./helpers/recipe-provider.ts";
import type { LLMProvider } from "../src/llm/provider.ts";
import type { McpConnector, McpPeer } from "../src/mcp/types.ts";
import { amapWeatherSchema, amapWeatherText } from "./helpers/amap-fixture.ts";
import { amapRemoteTools } from "./helpers/amap-catalog.ts";
import {
  howtocookRemoteTools,
  howtocookRecipe,
  howtocookBigWeek,
} from "./helpers/howtocook-fixture.ts";
import { DEFAULT_CONTENT_LIMITS, HOWTOCOOK_CONTENT_LIMITS } from "../src/config/limits.ts";
import {
  usdaRemoteTools,
  usdaSearchText,
  usdaDetailText,
  usdaComparisonText,
} from "./helpers/usda-fixture.ts";

const mocks = vi.hoisted(() => ({
  loadEnv: vi.fn(),
  createInterface: vi.fn(),
  createAgent: vi.fn(),
  run: vi.fn(),
  prepareMemory: vi.fn(),
  mcpConnect: vi.fn<McpConnector>(),
  mcpListTools: vi.fn<McpPeer["listTools"]>(),
  mcpCallTool: vi.fn<McpPeer["callTool"]>(),
  mcpClose: vi.fn<McpPeer["close"]>(),
}));

vi.mock("../src/config/env.ts", () => ({ loadProjectEnv: mocks.loadEnv }));

vi.mock("node:readline/promises", () => ({
  createInterface: mocks.createInterface,
}));

vi.mock("../src/mcp/client.ts", () => ({ connectMcp: mocks.mcpConnect }));
vi.mock("../src/app/persistent-memory.ts", () => ({
  preparePersistentMemory: mocks.prepareMemory,
}));

vi.mock("../src/agent/runtime.ts", () => ({
  AgentRuntime: class {
    constructor(...args: unknown[]) {
      mocks.createAgent(...args);
    }

    run = mocks.run;
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let originalExitCode: typeof process.exitCode;
const traceDirectories: string[] = [];
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("AGENT_MEMORY", "");
  vi.stubEnv("AGENT_SESSION_ID", "");
  vi.stubEnv("AMAP_MAPS_API_KEY", "");
  vi.stubEnv("HOWTOCOOK_MCP_URL", "");
  vi.stubEnv("HOWTOCOOK_MCP_TOKEN", "");
  vi.stubEnv("USDA_MCP_URL", "");
  vi.stubEnv("USDA_MCP_TOKEN", "");
  vi.stubEnv("EMBEDDING_ENDPOINT", "");
  vi.stubEnv("EMBEDDING_API_KEY", "");
  vi.stubEnv("EMBEDDING_MODEL", "");
  vi.stubEnv("AGENT_TRACE", "");
  vi.stubEnv("AGENT_TRACE_FILE", "");
  originalExitCode = process.exitCode;
  mocks.mcpClose.mockResolvedValue(undefined);
  mocks.mcpListTools.mockResolvedValue([
    {
      name: "echo",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
        additionalProperties: false,
      },
    },
  ]);
  mocks.mcpCallTool.mockImplementation(async (_name, args) => ({
    isError: false,
    content: [{ type: "text", text: String(args.message) }],
  }));
  mocks.mcpConnect.mockImplementation(async () => ({
    listTools: mocks.mcpListTools,
    callTool: mocks.mcpCallTool,
    close: mocks.mcpClose,
  }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mocks.createInterface.mockReset();
  mocks.loadEnv.mockReset();
  mocks.createAgent.mockReset();
  mocks.run.mockReset();
  mocks.prepareMemory.mockReset();
  mocks.mcpConnect.mockReset();
  mocks.mcpListTools.mockReset();
  mocks.mcpCallTool.mockReset();
  mocks.mcpClose.mockReset();
  process.exitCode = originalExitCode;
  for (const directory of traceDirectories.splice(0)) {
    const resolved = path.resolve(directory);
    if (
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !path.basename(resolved).startsWith("silverlife-cli-trace-")
    )
      throw new Error("Unexpected CLI trace temporary path");
    await rm(resolved, { recursive: true, force: true });
  }
});

async function createTraceDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-cli-trace-"));
  traceDirectories.push(directory);
  return directory;
}

async function enableFileTrace() {
  const filePath = path.join(await createTraceDirectory(), "logs", "cli.jsonl");
  vi.stubEnv("AGENT_TRACE", "1");
  vi.stubEnv("AGENT_TRACE_FILE", filePath);
  const traceModule = await import("../src/observability/trace.ts");
  const create = traceModule.createFileTraceLogger;
  const flushed = deferred<void>();
  const close = vi.fn();
  vi.spyOn(traceModule, "createFileTraceLogger").mockImplementation(async (...args) => {
    const logger = await create(...args);
    return {
      ...logger,
      async close() {
        await logger.close();
        close();
        flushed.resolve();
      },
    };
  });
  return { filePath, flushed, close };
}

function createTerminal(inputs: string[], approvalAnswer = "拒绝") {
  const closed = deferred<void>();
  const rl = Object.assign(new EventEmitter(), {
    question: vi.fn(async (prompt: string) =>
      prompt === "你> " ? inputs.shift()! : approvalAnswer,
    ),
    close: vi.fn(() => closed.resolve()),
  });
  mocks.createInterface.mockReturnValue(rl);
  return { rl, closed };
}

async function useRealAgent(provider: LLMProvider) {
  const { AgentRuntime: RealAgentRuntime } =
    await vi.importActual<typeof import("../src/agent/runtime.ts")>("../src/agent/runtime.ts");
  mocks.run.mockImplementationOnce(
    async (...args: Parameters<InstanceType<typeof RealAgentRuntime>["run"]>) => {
      const [, registry, options] = mocks.createAgent.mock.calls[0];
      return new RealAgentRuntime(provider, registry, options).run(...args);
    },
  );
}

describe("CLI MCP integration", () => {
  beforeEach(() => {
    vi.stubEnv("LLM_API_KEY", "test-key");
    vi.stubEnv("LLM_MODEL", "test-model");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("opts into PostgreSQL, resumes an owned session, explicitly recalls and creates a new session on reset", async () => {
    vi.stubEnv("AGENT_MEMORY", "1");
    vi.stubEnv("AGENT_SESSION_ID", "saved-session");
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("DB_HOST", "fixture.example.test");
    vi.stubEnv("DB_USER", "fixture");
    vi.stubEnv("DB_NAME", "fixture");
    const answer = vi.fn(async () => ({
      turn: { status: "completed", output: "saved reply" },
      executed: true,
    }));
    const get = vi.fn(async () => ({ id: "saved-session" }));
    const create = vi.fn(async () => ({ id: "new-session" }));
    const close = vi.fn(async () => {});
    mocks.prepareMemory.mockResolvedValue({
      principal: { userId: "local_user" },
      sessions: { get, create },
      conversation: () => ({ answer }),
      close,
    });
    const { closed } = createTerminal(["/recall gamma", "/reset", "new input", "/exit"]);
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(get).toHaveBeenCalledWith({ userId: "local_user" }, "saved-session");
    expect(answer.mock.calls[0]).toEqual([
      { userId: "local_user" },
      "saved-session",
      expect.any(String),
      "gamma",
      expect.objectContaining({ recallHistory: true }),
    ]);
    expect(answer.mock.calls[1]).toEqual([
      { userId: "local_user" },
      "new-session",
      expect.any(String),
      "new input",
      expect.objectContaining({ recallHistory: false }),
    ]);
    expect(create).toHaveBeenCalledOnce();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("loads project configuration before reading model configuration or initializing services", async () => {
    vi.stubEnv("LLM_API_KEY", "");
    vi.stubEnv("LLM_MODEL", "");
    mocks.loadEnv.mockImplementation(() => {
      vi.stubEnv("LLM_API_KEY", "fixture-env-key");
      vi.stubEnv("LLM_MODEL", "fixture-env-model");
    });
    const { closed } = createTerminal(["/exit"]);
    await import("../src/app/cli.ts");
    await closed.promise;
    expect(mocks.loadEnv).toHaveBeenCalledOnce();
    expect(mocks.createAgent).toHaveBeenCalledOnce();
    expect(mocks.loadEnv.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.mcpConnect.mock.invocationCallOrder[0],
    );
  });

  it("does not create a Trace file unless AGENT_TRACE is enabled", async () => {
    const traceModule = await import("../src/observability/trace.ts");
    const create = vi.spyOn(traceModule, "createFileTraceLogger");
    const { closed } = createTerminal(["/exit"]);
    await import("../src/app/cli.ts");
    await closed.promise;
    expect(create).not.toHaveBeenCalled();
  });

  it("cleans up the file logger when MCP initialization fails", async () => {
    const trace = await enableFileTrace();
    mocks.mcpListTools.mockRejectedValueOnce(new Error("discovery failed"));
    const { closed } = createTerminal([]);
    await import("../src/app/cli.ts");
    await closed.promise;
    await trace.flushed.promise;
    expect(trace.close).toHaveBeenCalledOnce();
    expect(await readFile(trace.filePath, "utf8")).toBe("");
    expect(mocks.mcpClose).toHaveBeenCalledOnce();
    expect(mocks.createAgent).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
  });

  it("fails before MCP initialization when the configured Trace path cannot be opened", async () => {
    const blocked = path.join(await createTraceDirectory(), "blocked");
    await writeFile(blocked, "not a directory");
    vi.stubEnv("AGENT_TRACE", "1");
    vi.stubEnv("AGENT_TRACE_FILE", path.join(blocked, "trace.jsonl"));
    const { closed, rl } = createTerminal([]);
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(mocks.mcpConnect).not.toHaveBeenCalled();
    expect(rl.question).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith("Trace 日志初始化失败，请检查日志路径和写入权限");
  });

  it.each([
    {
      remoteName: "mcp_howtocook_getRecipeById",
      marker: "根据 query",
      request: "请用 HowToCook 查询西红柿炒鸡蛋的做法",
      query: "HowToCook 按菜名查询食材和做法",
      args: { query: "西红柿炒鸡蛋" },
      data: howtocookRecipe,
    },
    {
      remoteName: "mcp_howtocook_recommendMeals",
      marker: "一周菜单及购物清单",
      request: "请用 HowToCook 为2人安排一周菜单，对虾过敏，不吃香菜",
      query: "HowToCook 规划一周菜单及购物清单",
      args: { peopleCount: 2, allergies: ["虾"], avoidItems: ["香菜"] },
      data: howtocookBigWeek,
    },
  ])(
    "dynamically loads HowToCook $remoteName through the real Runtime and Policy",
    async (test) => {
      vi.stubEnv("HOWTOCOOK_MCP_URL", "https://private.example.test/mcp");
      vi.stubEnv("HOWTOCOOK_MCP_TOKEN", "private-cli-token");
      vi.stubEnv("EMBEDDING_ENDPOINT", "https://embedding.example.test/v1/embeddings");
      vi.stubEnv("EMBEDDING_API_KEY", "fake-embedding-key");
      vi.stubEnv("EMBEDDING_MODEL", "test-embedding");
      const embed = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const { input } = JSON.parse(String(init?.body)) as { input: string[] };
        return Response.json({
          data: input.map((text, index) => ({
            index,
            embedding: text.includes(test.marker) || text === test.query ? [1, 0] : [0, 1],
          })),
        });
      });
      vi.stubGlobal("fetch", embed);
      const cookingCall = vi.fn<McpPeer["callTool"]>().mockResolvedValue({
        isError: false,
        content: [{ type: "text", text: JSON.stringify(test.data, null, 2) }],
      });
      if (test.remoteName === "mcp_howtocook_recommendMeals")
        expect(JSON.stringify(test.data, null, 2).length).toBeGreaterThan(144_587);
      const cookingClose = vi.fn<McpPeer["close"]>().mockResolvedValue(undefined);
      mocks.mcpConnect.mockImplementation(async (config) =>
        config.id === "howtocook"
          ? {
              listTools: async () => howtocookRemoteTools,
              callTool: cookingCall,
              close: cookingClose,
            }
          : { listTools: mocks.mcpListTools, callTool: mocks.mcpCallTool, close: mocks.mcpClose },
      );
      const { rl, closed } = createTerminal([test.request, "/exit"]);
      let round = 0;
      await useRealAgent({
        async generate(messages, tools) {
          if (++round === 1) {
            expect(tools.map((tool) => tool.name)).toEqual(["searchTools"]);
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "search-cooking",
                  name: "searchTools",
                  argumentsJson: JSON.stringify({ query: test.query, limit: 1 }),
                },
              ],
            };
          }
          const cooking = tools.find((tool) => tool.description.includes(test.marker));
          expect(cooking?.name).toMatch(/^mcp_howtocook_/u);
          expect(tools.map((tool) => tool.name)).toEqual([cooking!.name, "searchTools"]);
          if (round === 2) {
            expect(cookingCall).not.toHaveBeenCalled();
            return {
              type: "tool_calls",
              calls: [
                { id: "cooking", name: cooking!.name, argumentsJson: JSON.stringify(test.args) },
              ],
            };
          }
          const result = messages.find(
            (message) => message.role === "tool" && message.toolCallId === "cooking",
          );
          expect(JSON.parse(result!.content!)).toMatchObject({
            ok: true,
            data: { source: "mcp", serverId: "howtocook", toolName: test.remoteName },
          });
          expect(JSON.parse(JSON.parse(result!.content!).data.text)).toEqual(test.data);
          if (test.remoteName === "mcp_howtocook_recommendMeals") {
            expect(result!.content!.length).toBeGreaterThan(
              DEFAULT_CONTENT_LIMITS.runToolResultChars,
            );
            expect(result!.content!.length).toBeLessThan(HOWTOCOOK_CONTENT_LIMITS.toolResultChars);
          }
          return { type: "final", content: "HowToCook 查询完成" };
        },
      });
      await import("../src/app/cli.ts");
      await closed.promise;
      await vi.waitFor(() => expect(cookingClose).toHaveBeenCalledOnce());
      expect(round).toBe(3);
      expect(cookingCall).toHaveBeenCalledExactlyOnceWith(
        test.remoteName,
        test.args,
        expect.any(AbortSignal),
      );
      expect(mocks.mcpClose).toHaveBeenCalledOnce();
      expect(rl.question).toHaveBeenCalledTimes(2);
      expect(console.log).toHaveBeenCalledWith("Loaded 6 approved MCP tool(s)");
      expect(console.log).toHaveBeenCalledWith("Semantic tool search enabled (10 indexed tools)");
      expect(embed).toHaveBeenCalledTimes(2);
      const indexed = JSON.stringify(embed.mock.calls[0][1]?.body);
      expect(indexed).not.toContain("private.example.test");
      expect(indexed).not.toContain("private-cli-token");
      expect(console.log).toHaveBeenCalledWith("SilverLife> HowToCook 查询完成\n");
    },
  );

  it.each([
    {
      remoteName: "usda_search_foods",
      marker: "USDA 食材营养搜索",
      args: { query: "banana raw", pageSize: 3 },
      text: usdaSearchText(101),
    },
    {
      remoteName: "usda_get_food",
      marker: "USDA 单个食材营养详情",
      args: { fdcId: 101, quantity: 200, unit: "g" },
      text: usdaDetailText,
    },
    {
      remoteName: "usda_compare_foods",
      marker: "USDA 食材营养比较",
      args: { fdcIds: [101, 102], nutrients: [1003, 1008] },
      text: usdaComparisonText,
    },
  ])(
    "dynamically discovers USDA $remoteName and preserves nutrition text through the real Runtime",
    async (test) => {
      vi.stubEnv("USDA_MCP_URL", "https://usda.example.test/mcp");
      vi.stubEnv("EMBEDDING_ENDPOINT", "https://embedding.example.test/v1/embeddings");
      vi.stubEnv("EMBEDDING_API_KEY", "fake-embedding-key");
      vi.stubEnv("EMBEDDING_MODEL", "test-embedding");
      const embed = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const { input } = JSON.parse(String(init?.body)) as { input: string[] };
        return Response.json({
          data: input.map((text, index) => ({
            index,
            embedding: text.includes(test.marker) ? [1, 0] : [0, 1],
          })),
        });
      });
      vi.stubGlobal("fetch", embed);
      const call = vi.fn<McpPeer["callTool"]>().mockResolvedValue({
        isError: false,
        content: [{ type: "text", text: test.text }],
      });
      const close = vi.fn<McpPeer["close"]>().mockResolvedValue(undefined);
      mocks.mcpConnect.mockImplementation(async (config) =>
        config.id === "usda"
          ? {
              listTools: async () => usdaRemoteTools,
              callTool: call,
              close,
            }
          : { listTools: mocks.mcpListTools, callTool: mocks.mcpCallTool, close: mocks.mcpClose },
      );
      const { closed, rl } = createTerminal(["请查询 USDA 食材营养", "/exit"]);
      let round = 0;
      await useRealAgent({
        async generate(messages, tools) {
          if (++round === 1) {
            expect(tools.map((tool) => tool.name)).toEqual(["searchTools"]);
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "find-usda",
                  name: "searchTools",
                  argumentsJson: JSON.stringify({ query: test.marker, limit: 1 }),
                },
              ],
            };
          }
          const tool = tools.find((tool) => tool.description.includes(test.marker));
          expect(tool?.name).toMatch(/^mcp_usda_/u);
          expect(tools.map((entry) => entry.name)).toEqual([tool!.name, "searchTools"]);
          if (round === 2) {
            expect(call).not.toHaveBeenCalled();
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "call-usda",
                  name: tool!.name,
                  argumentsJson: JSON.stringify(test.args),
                },
              ],
            };
          }
          const result = messages.find(
            (message) => message.role === "tool" && message.toolCallId === "call-usda",
          );
          expect(JSON.parse(result!.content!)).toMatchObject({
            ok: true,
            data: { source: "mcp", serverId: "usda", toolName: test.remoteName, text: test.text },
          });
          return { type: "final", content: "USDA 营养查询完成" };
        },
      });
      await import("../src/app/cli.ts");
      await closed.promise;
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(round).toBe(3);
      expect(call).toHaveBeenCalledExactlyOnceWith(
        test.remoteName,
        test.args,
        expect.any(AbortSignal),
      );
      expect(embed).toHaveBeenCalledTimes(2);
      const indexed = String(embed.mock.calls[0][1]?.body);
      expect(indexed).not.toContain("usda_get_foods");
      expect(indexed).not.toContain("usda_list_nutrients");
      expect(indexed).not.toContain("usda.caseyjhand.com");
      expect(console.log).toHaveBeenCalledWith("Loaded 4 approved MCP tool(s)");
      expect(console.log).toHaveBeenCalledWith("SilverLife> USDA 营养查询完成\n");
      expect(rl.question).toHaveBeenCalledTimes(2); // read tools never prompt for approval
      expect(mocks.mcpClose).toHaveBeenCalledOnce();
    },
  );

  it("uses Embedding search to load Amap weather in the next real Runtime model request", async () => {
    vi.stubEnv(
      "EMBEDDING_ENDPOINT",
      "https://test-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/embeddings",
    );
    vi.stubEnv("EMBEDDING_API_KEY", "fake-embedding-key");
    vi.stubEnv("EMBEDDING_MODEL", "qwen3.7-text-embedding");
    vi.stubEnv("AMAP_MAPS_API_KEY", "fake-amap-key");
    const embed = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({
        data: input.map((text, index) => ({
          index,
          embedding:
            text.includes("工具名称：mcp_amap_maps_weather_") || text === "查询城市天气"
              ? [1, 0]
              : [0, 1],
        })),
      });
    });
    vi.stubGlobal("fetch", embed);
    mocks.mcpListTools.mockResolvedValue([
      {
        name: "echo",
        inputSchema: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        },
      },
      ...amapRemoteTools,
    ]);
    mocks.mcpCallTool.mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: amapWeatherText }],
    });
    const { closed } = createTerminal(["查询北京天气", "/exit"]);
    let round = 0;
    await useRealAgent({
      async generate(messages, tools) {
        if (++round === 1) {
          expect(tools.map((tool) => tool.name)).toEqual(["searchTools"]);
          return {
            type: "tool_calls",
            calls: [
              {
                id: "search-weather",
                name: "searchTools",
                argumentsJson: '{"query":"查询城市天气","limit":1}',
              },
            ],
          };
        }
        const weather = tools.find((tool) => tool.name.startsWith("mcp_amap_maps_weather_"));
        expect(weather?.parameters).toMatchObject({ required: ["city"] });
        expect(tools.map((tool) => tool.name)).toEqual([weather!.name, "searchTools"]);
        if (round === 2) {
          expect(mocks.mcpCallTool).not.toHaveBeenCalled();
          return {
            type: "tool_calls",
            calls: [
              { id: "discovered-weather", name: weather!.name, argumentsJson: '{"city":"北京市"}' },
            ],
          };
        }
        const result = messages.find(
          (message) => message.role === "tool" && message.toolCallId === "discovered-weather",
        );
        expect(JSON.parse(result!.content!)).toMatchObject({
          ok: true,
          data: { serverId: "amap", text: amapWeatherText },
        });
        return { type: "final", content: "北京天气查询完成" };
      },
    });
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(mocks.mcpClose).toHaveBeenCalledTimes(2));
    expect(round).toBe(3);
    expect(embed).toHaveBeenCalledTimes(2);
    const indexInput = JSON.parse(String(embed.mock.calls[0][1]?.body)).input as string[];
    expect(indexInput.some((text) => text.includes("工具名称：startWorkflow"))).toBe(true);
    expect(indexInput.some((text) => text.includes("工具名称：loadSkill"))).toBe(true);
    expect(indexInput.join("\n")).not.toContain("fake-amap-key");
    expect(console.log).toHaveBeenCalledWith("Semantic tool search enabled (15 indexed tools)");
    expect(console.log).toHaveBeenCalledWith("SilverLife> 北京天气查询完成\n");
    expect(mocks.mcpCallTool).toHaveBeenCalledExactlyOnceWith(
      "maps_weather",
      { city: "北京市" },
      expect.any(AbortSignal),
    );
  });

  it("stops startup and closes MCP if the configured embedding index fails", async () => {
    vi.stubEnv("EMBEDDING_ENDPOINT", "https://example.com/v1/embeddings");
    vi.stubEnv("EMBEDDING_API_KEY", "fake-embedding-key");
    vi.stubEnv("EMBEDDING_MODEL", "qwen3.7-text-embedding");
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("private upstream error", { status: 500 })),
    );
    const { closed, rl } = createTerminal(["/exit"]);
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(mocks.createAgent).not.toHaveBeenCalled();
    expect(rl.question).not.toHaveBeenCalled();
    expect(mocks.mcpClose).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(
      "工具向量索引初始化失败，请检查 Embedding 配置、模型权限和网络",
    );
  });

  it("discovers and authorizes MCP tools before Agent creation, then calls echo through the real Runtime", async () => {
    const { closed } = createTerminal(["回显 hello", "/exit"]);
    let modelCalls = 0;
    await useRealAgent({
      async generate(messages, tools) {
        modelCalls++;
        if (modelCalls === 1) {
          const echo = tools.find((tool) => tool.name.startsWith("mcp_demo_echo_"));
          expect(echo).toBeDefined();
          expect(tools.map((tool) => tool.name)).toContain("searchRecipes");
          return {
            type: "tool_calls",
            calls: [{ id: "mcp-cli", name: echo!.name, argumentsJson: '{"message":"hello"}' }],
          };
        }
        const result = messages.find(
          (message) => message.role === "tool" && message.toolCallId === "mcp-cli",
        );
        expect(JSON.parse(result!.content!)).toMatchObject({
          ok: true,
          data: { source: "mcp", serverId: "demo", toolName: "echo", text: "hello" },
        });
        return { type: "final", content: "hello" };
      },
    });
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(mocks.mcpClose).toHaveBeenCalledOnce());
    expect(mocks.mcpConnect.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createAgent.mock.invocationCallOrder[0],
    );
    expect(mocks.mcpCallTool).toHaveBeenCalledExactlyOnceWith(
      "echo",
      { message: "hello" },
      expect.any(AbortSignal),
    );
    expect(console.log).toHaveBeenCalledWith("Loaded 1 approved MCP tool(s)");
    expect(console.log).toHaveBeenCalledWith("SilverLife> hello\n");
  });

  it("registers Amap when configured and calls weather through the real Runtime and Policy", async () => {
    vi.stubEnv("AMAP_MAPS_API_KEY", "fake-cli-amap-key");
    const weatherCall = vi.fn<McpPeer["callTool"]>().mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: amapWeatherText }],
    });
    const weatherClose = vi.fn<McpPeer["close"]>().mockResolvedValue(undefined);
    mocks.mcpConnect.mockImplementation(async (config) =>
      config.id === "amap"
        ? {
            async listTools() {
              return amapRemoteTools;
            },
            callTool: weatherCall,
            close: weatherClose,
          }
        : { listTools: mocks.mcpListTools, callTool: mocks.mcpCallTool, close: mocks.mcpClose },
    );
    const { rl, closed } = createTerminal(["请查北京天气", "/exit"]);
    let modelCalls = 0;
    await useRealAgent({
      async generate(messages, tools) {
        if (++modelCalls === 1) {
          const weather = tools.find((tool) => tool.name.startsWith("mcp_amap_maps_weather_"));
          expect(weather).toBeDefined();
          expect(tools.some((tool) => tool.name.includes("maps_text_search"))).toBe(true);
          expect(tools.some((tool) => tool.name.includes("maps_search_detail"))).toBe(true);
          expect(tools.some((tool) => tool.name.startsWith("mcp_demo_echo_"))).toBe(true);
          return {
            type: "tool_calls",
            calls: [
              {
                id: "amap-cli",
                name: weather!.name,
                argumentsJson: '{"city":"北京市"}',
              },
            ],
          };
        }
        const result = messages.find(
          (message) => message.role === "tool" && message.toolCallId === "amap-cli",
        );
        expect(JSON.parse(result!.content!)).toMatchObject({
          ok: true,
          data: {
            source: "mcp",
            serverId: "amap",
            toolName: "maps_weather",
            text: amapWeatherText,
          },
        });
        return { type: "final", content: "已查询北京天气" };
      },
    });
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(weatherClose).toHaveBeenCalledOnce());
    expect(mocks.mcpConnect.mock.calls.map(([config]) => config.id)).toEqual(["demo", "amap"]);
    expect(weatherCall).toHaveBeenCalledExactlyOnceWith(
      "maps_weather",
      { city: "北京市" },
      expect.any(AbortSignal),
    );
    expect(mocks.mcpCallTool).not.toHaveBeenCalled();
    expect(mocks.mcpClose).toHaveBeenCalledOnce();
    expect(rl.question).toHaveBeenCalledTimes(2);
    expect(console.log).toHaveBeenCalledWith("Loaded 11 approved MCP tool(s)");
    expect(console.log).toHaveBeenCalledWith("SilverLife> 已查询北京天气\n");
  });

  it("stops CLI startup and closes both peers if the configured Amap schema is unsupported", async () => {
    vi.stubEnv("AMAP_MAPS_API_KEY", "fake-cli-amap-key");
    const amapClose = vi.fn<McpPeer["close"]>().mockResolvedValue(undefined);
    mocks.mcpConnect.mockImplementation(async (config) =>
      config.id === "amap"
        ? {
            async listTools() {
              return [{ name: "maps_weather", inputSchema: { ...amapWeatherSchema, allOf: [] } }];
            },
            callTool: mocks.mcpCallTool,
            close: amapClose,
          }
        : { listTools: mocks.mcpListTools, callTool: mocks.mcpCallTool, close: mocks.mcpClose },
    );
    const { rl, closed } = createTerminal(["/exit"]);
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(process.exitCode).toBe(1));
    expect(mocks.createAgent).not.toHaveBeenCalled();
    expect(mocks.mcpCallTool).not.toHaveBeenCalled();
    expect(rl.question).not.toHaveBeenCalled();
    expect(amapClose).toHaveBeenCalledOnce();
    expect(mocks.mcpClose).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "requires terminal approval for an approved MCP write tool: approved=%s",
    async (approved) => {
      const { attachMcpToHarness } = await import("../src/mcp/harness.ts");
      const bootstrap = await import("../src/mcp/bootstrap.ts");
      vi.spyOn(bootstrap, "prepareMcpTools").mockImplementation((registry) =>
        attachMcpToHarness({
          registry,
          servers: [
            {
              id: "notes",
              transport: { kind: "stdio", command: "fake-mcp", args: [] },
              tools: [{ remoteName: "save_note", description: "保存便签", effect: "write" }],
            },
          ],
        }),
      );
      mocks.mcpListTools.mockResolvedValue([
        {
          name: "save_note",
          inputSchema: {
            type: "object",
            properties: { message: { type: "string" } },
            required: ["message"],
            additionalProperties: false,
          },
        },
      ]);
      const { rl, closed } = createTerminal(["保存便签", "/exit"], approved ? "确认" : "拒绝");
      let modelCalls = 0;
      await useRealAgent({
        async generate(messages, tools) {
          if (++modelCalls === 1) {
            const note = tools.find((tool) => tool.name.startsWith("mcp_notes_save_note_"));
            expect(note).toBeDefined();
            return {
              type: "tool_calls",
              calls: [
                { id: "write-cli", name: note!.name, argumentsJson: '{"message":"private-note"}' },
              ],
            };
          }
          const message = messages.find(
            (item) => item.role === "tool" && item.toolCallId === "write-cli",
          );
          const result = JSON.parse(message!.content!);
          expect(result.ok).toBe(approved);
          if (!approved) expect(result.error.code).toBe("POLICY_APPROVAL_DENIED");
          return { type: "final", content: approved ? "已保存" : "未保存" };
        },
      });
      await import("../src/app/cli.ts");
      await closed.promise;
      await vi.waitFor(() => expect(mocks.mcpClose).toHaveBeenCalledOnce());
      expect(rl.question).toHaveBeenCalledWith("\n确认执行吗？输入“确认”才会执行：", {
        signal: expect.any(AbortSignal),
      });
      expect(console.log).toHaveBeenCalledWith("服务：notes");
      expect(console.log).toHaveBeenCalledWith("工具：save_note");
      expect(console.log).toHaveBeenCalledWith(
        JSON.stringify({ message: "private-note" }, null, 2),
      );
      expect(mocks.mcpCallTool).toHaveBeenCalledTimes(approved ? 1 : 0);
    },
  );

  it("propagates Ctrl+C to an in-flight MCP request and closes the connection on exit", async () => {
    const started = deferred<AbortSignal>();
    mocks.mcpCallTool.mockImplementation(async (_name, _args, signal) => {
      started.resolve(signal!);
      return new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    });
    const { rl, closed } = createTerminal(["回显 wait", "/exit"]);
    await useRealAgent({
      async generate(_messages, tools) {
        const echo = tools.find((tool) => tool.name.startsWith("mcp_demo_echo_"))!;
        return {
          type: "tool_calls",
          calls: [{ id: "cancel-mcp", name: echo.name, argumentsJson: '{"message":"wait"}' }],
        };
      },
    });
    await import("../src/app/cli.ts");
    const signal = await started.promise;
    rl.emit("SIGINT");
    await closed.promise;
    await vi.waitFor(() => expect(mocks.mcpClose).toHaveBeenCalledOnce());
    expect(signal.aborted).toBe(true);
    expect(mocks.mcpCallTool).toHaveBeenCalledOnce();
  });

  it("closes readline and aborts startup when MCP discovery fails", async () => {
    mocks.mcpListTools.mockRejectedValueOnce(new Error("discovery failed"));
    const { rl, closed } = createTerminal([]);
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith("MCP_DISCOVERY_FAILED"));
    expect(mocks.createAgent).not.toHaveBeenCalled();
    expect(mocks.mcpClose).toHaveBeenCalledOnce();
    expect(rl.close).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it("closes an initialized MCP connection if later Agent setup fails", async () => {
    mocks.createAgent.mockImplementationOnce(() => {
      throw new Error("Agent setup failed");
    });
    const { closed } = createTerminal([]);
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith("Agent setup failed"));
    expect(mocks.mcpClose).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });

  it("closes the MCP connection when terminal input ends", async () => {
    const { rl, closed } = createTerminal([]);
    rl.question.mockRejectedValueOnce(new Error("input closed"));
    await import("../src/app/cli.ts");
    await closed.promise;
    await vi.waitFor(() => expect(mocks.mcpClose).toHaveBeenCalledOnce());
    expect(mocks.run).not.toHaveBeenCalled();
  });
});

describe("CLI cancellation", () => {
  it("starts and resumes the recipe workflow through the existing CLI", async () => {
    const trace = await enableFileTrace();
    vi.stubEnv("LLM_API_KEY", "test-key");
    vi.stubEnv("LLM_MODEL", "test-model");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const closed = deferred<void>();
    const inputs = ["推荐晚餐", "我有番茄和鸡蛋", "/exit"];
    const rl = Object.assign(new EventEmitter(), {
      question: vi.fn(async () => inputs.shift()!),
      close: vi.fn(() => closed.resolve()),
    });
    mocks.createInterface.mockReturnValue(rl);
    const { OpenAICompatibleProvider } = await import("../src/llm/openai-compatible.ts");
    vi.spyOn(OpenAICompatibleProvider.prototype, "generate").mockImplementation(
      recipeProvider().generate,
    );
    const { AgentRuntime: RealAgentRuntime } =
      await vi.importActual<typeof import("../src/agent/runtime.ts")>("../src/agent/runtime.ts");
    const responses: ModelResponse[] = [
      {
        type: "tool_calls",
        calls: [
          { id: "skill-cli", name: "loadSkill", argumentsJson: '{"name":"recipe-recommendation"}' },
        ],
      },
      {
        type: "tool_calls",
        calls: [
          {
            id: "start-cli",
            name: "startWorkflow",
            argumentsJson: '{"workflowId":"recipe-recommendation"}',
          },
        ],
      },
      { type: "final", content: "已登记流程" },
    ];
    mocks.run.mockImplementationOnce(
      async (...args: Parameters<InstanceType<typeof RealAgentRuntime>["run"]>) => {
        const [, registry, options] = mocks.createAgent.mock.calls[0];
        const agent = new RealAgentRuntime(
          {
            async generate() {
              const response = responses.shift();
              if (!response) throw new Error("Unexpected model call");
              return response;
            },
          },
          registry,
          options,
        );
        return agent.run(...args);
      },
    );

    await import("../src/app/cli.ts");
    await closed.promise;
    await trace.flushed.promise;

    const traceText = await readFile(trace.filePath, "utf8");
    const events = traceText
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    const parent = events.find((event) => event.type === "session_agent_started");
    const child = events.find((event) => event.type === "workflow_step_started");
    expect(parent).toBeDefined();
    expect(child).toMatchObject({
      sessionId: parent.sessionId,
      taskId: parent.taskId,
      parentRunId: parent.runId,
    });
    expect(events.some((event) => event.type === "run_finished")).toBe(true);
    expect(
      events.some(
        (event) => event.type === "workflow_invocation_finished" && event.status === "completed",
      ),
    ).toBe(true);
    expect(events.every((event) => Number.isFinite(Date.parse(event.timestamp)))).toBe(true);
    expect(traceText).not.toContain("我有番茄和鸡蛋");
    expect(traceText).not.toContain("test-key");
    expect(trace.close).toHaveBeenCalledOnce();
    expect(log.mock.calls.some(([line]) => String(line).startsWith("[trace]"))).toBe(false);
    expect(
      vi.mocked(console.error).mock.calls.some(([line]) => String(line).startsWith("[trace]")),
    ).toBe(false);

    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(responses).toHaveLength(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("请告诉我家里有哪些食材"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("番茄炒蛋"));
  });

  it("aborts the active run and excludes its partial messages from the next run", async () => {
    vi.stubEnv("LLM_API_KEY", "test-key");
    vi.stubEnv("LLM_MODEL", "test-model");

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    const firstInput = deferred<string>();
    const firstRun = deferred<AgentRunResult>();
    const closed = deferred<void>();
    const inputs = [
      () => firstInput.promise,
      async () => "second",
      async () => "third",
      async () => "/reset",
      async () => "fourth",
      async () => "/exit",
    ];
    const rl = Object.assign(new EventEmitter(), {
      question: vi.fn(() => inputs.shift()!()),
      close: vi.fn(() => closed.resolve()),
    });

    mocks.createInterface.mockReturnValue(rl);
    mocks.run.mockImplementationOnce(() => firstRun.promise);
    mocks.run.mockResolvedValueOnce({
      status: "completed",
      text: "done",
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "second" },
        { role: "assistant", content: "done" },
      ],
      modelCalls: 1,
      toolCalls: 0,
      contextState: { summary: "previous conversation", compactedTurnCount: 1 },
    } satisfies AgentRunResult);
    mocks.run.mockResolvedValueOnce({
      status: "completed",
      text: "third done",
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "third" },
        { role: "assistant", content: "third done" },
      ],
      modelCalls: 1,
      toolCalls: 0,
      contextState: createContextState(),
    } satisfies AgentRunResult);
    mocks.run.mockResolvedValueOnce({
      status: "completed",
      text: "fourth done",
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "fourth" },
        { role: "assistant", content: "fourth done" },
      ],
      modelCalls: 1,
      toolCalls: 0,
      contextState: createContextState(),
    } satisfies AgentRunResult);

    await import("../src/app/cli.ts");
    await vi.waitFor(() => expect(mocks.createAgent).toHaveBeenCalledTimes(1));

    const runtimeOptions = mocks.createAgent.mock.calls[0]?.[2];
    const registry = mocks.createAgent.mock.calls[0]?.[1];
    expect(mocks.createInterface.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createAgent.mock.invocationCallOrder[0],
    );
    expect(registry.get("createReminder")).toBeDefined();
    expect(registry.get("loadSkill")).toBeDefined();
    expect(registry.get("startWorkflow")).toBeDefined();
    expect(runtimeOptions).toMatchObject({
      maxModelCalls: 16,
      maxToolCalls: 32,
    });
    expect(runtimeOptions.policyEngine.evaluate("searchRecipes")).toEqual({ allowed: true });
    expect(runtimeOptions.policyEngine.evaluate("loadSkill")).toEqual({ allowed: true });
    expect(runtimeOptions.policyEngine.evaluate("startWorkflow")).toEqual({ allowed: true });
    const loadResult = await new ToolExecutor(registry, {
      policyEngine: runtimeOptions.policyEngine,
    }).execute({
      id: "call_skill",
      name: "loadSkill",
      argumentsJson: '{"name":"recipe-recommendation"}',
    });
    expect(JSON.parse(loadResult.content)).toMatchObject({
      ok: true,
      data: {
        status: "loaded",
        skill: { name: "recipe-recommendation" },
      },
    });
    expect(runtimeOptions.policyEngine.evaluate("createReminder")).toMatchObject({
      allowed: false,
      code: "POLICY_APPROVAL_REQUIRED",
    });
    expect(runtimeOptions.approvalTimeoutMs).toBe(60_000);
    expect(runtimeOptions.policyEngine.evaluate("otherTool")).toMatchObject({
      allowed: false,
      code: "POLICY_UNDECLARED_TOOL",
    });

    rl.emit("SIGINT");
    expect(log).toHaveBeenCalledWith("\n输入 /exit 可以退出程序。");

    firstInput.resolve("first");
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));

    const signal = mocks.run.mock.calls[0][2].signal as AbortSignal;
    expect(signal.aborted).toBe(false);

    rl.emit("SIGINT");
    expect(signal.aborted).toBe(true);
    expect(log).toHaveBeenCalledWith("\n正在取消当前任务...");

    firstRun.resolve({
      status: "cancelled",
      text: null,
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "first" },
        { role: "assistant", content: null, toolCalls: [] },
      ],
      modelCalls: 1,
      toolCalls: 0,
      contextState: createContextState(),
    });

    await closed.promise;

    expect(mocks.run).toHaveBeenCalledTimes(4);
    expect(mocks.run.mock.calls[1][1]).toEqual([]);
    expect(mocks.run.mock.calls[1][2].signal).not.toBe(signal);
    expect(mocks.run.mock.calls[1][2].contextState).toEqual(createContextState());
    expect(mocks.run.mock.calls[2][2].contextState).toEqual({
      summary: "previous conversation",
      compactedTurnCount: 1,
    });
    expect(mocks.run.mock.calls[3][1]).toEqual([]);
    expect(mocks.run.mock.calls[3][2].contextState).toEqual(createContextState());

    const request = {
      toolCallId: "call_reminder",
      toolName: "createReminder",
      argumentsJson: JSON.stringify({ time: "20:00", text: "喝水" }),
      signal: new AbortController().signal,
    };
    rl.question.mockResolvedValueOnce("确认");
    await expect(runtimeOptions.approvalHandler(request)).resolves.toBe(true);
    expect(rl.question).toHaveBeenLastCalledWith("\n确认创建吗？输入“确认”才会执行：", {
      signal: request.signal,
    });
    expect(log).toHaveBeenCalledWith("仅写入当前程序内存，不会设置系统提醒或发出通知。");

    rl.question.mockResolvedValueOnce("取消");
    await expect(runtimeOptions.approvalHandler(request)).resolves.toBe(false);
    const questionCount = rl.question.mock.calls.length;
    await expect(
      runtimeOptions.approvalHandler({ ...request, argumentsJson: '{"time":"20:00"}' }),
    ).resolves.toBe(false);
    await expect(
      runtimeOptions.approvalHandler({ ...request, toolName: "unknownTool" }),
    ).resolves.toBe(false);
    expect(rl.question).toHaveBeenCalledTimes(questionCount);
  });
});
