import Type from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prepareToolDiscovery } from "../src/app/tool-discovery.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import {
  SemanticToolRetriever,
  type ToolKnowledge,
} from "../src/tools/discovery/semantic-retriever.ts";
import { HttpEmbeddingProvider } from "../src/tools/discovery/embedding-provider.ts";

let originalExitCode: typeof process.exitCode;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  vi.resetModules();
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv(
    "EMBEDDING_ENDPOINT",
    "https://test-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/embeddings",
  );
  vi.stubEnv("EMBEDDING_API_KEY", "fake-embedding-key");
  vi.stubEnv("EMBEDDING_MODEL", "qwen3.7-text-embedding");
  fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return Response.json({
      data: input.map((text, index) => ({
        index,
        embedding:
          text.includes("工具名称：echoText") || text === "原样回显给定文字" ? [1, 0] : [0, 1],
      })),
    });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

function fixture() {
  const registry = new ToolRegistry();
  for (const name of ["echoText", "countCharacters", "blocked", "writeNote"]) {
    registry.register(
      defineTool({
        name,
        description: name === "echoText" ? "原样回显文字" : "测试工具",
        parameters: Type.Object({ text: Type.String() }),
        execute: ({ text }) => ({ text }),
      }),
    );
  }
  const policyEngine = new PolicyEngine([
    { toolName: "searchTools", effect: "read" },
    { toolName: "echoText", effect: "read" },
    { toolName: "countCharacters", effect: "read" },
    { toolName: "blocked", effect: "read", enabled: false },
    { toolName: "writeNote", effect: "write" },
  ]);
  return { registry, policyEngine };
}

describe("Embedding tool discovery bootstrap", () => {
  it("indexes only callable metadata, authenticates HTTP requests and ranks a query", async () => {
    const f = fixture();
    const prepared = await prepareToolDiscovery(f);
    expect(prepared?.indexedTools).toBe(2);
    expect(f.registry.get("searchTools")).toBeDefined();
    const [endpoint, init] = fetchMock.mock.calls[0];
    expect(endpoint).toBe(process.env.EMBEDDING_ENDPOINT);
    expect(init).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer fake-embedding-key" },
    });
    const body = JSON.parse(String(init?.body));
    expect(body.model).toBe("qwen3.7-text-embedding");
    expect(body.input).toHaveLength(2);
    expect(body.input.join("\n")).not.toMatch(/blocked|writeNote|fake-embedding-key/);
    expect(prepared?.toolExposure.agenticSearch?.maxInitialTools).toBe(0);
    const result = await prepared!.toolExposure.discovery.discover("原样回显给定文字", {
      limit: 1,
      eligibleToolNames: ["echoText", "countCharacters"],
    });
    expect(result).toEqual(["echoText"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("indexes write metadata only when an approval handler is available", async () => {
    const prepared = await prepareToolDiscovery({
      ...fixture(),
      approvalHandler: async () => false,
    });
    expect(prepared?.indexedTools).toBe(3);
    const { input } = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(input.some((text: string) => text.includes("工具名称：writeNote"))).toBe(true);
    expect(input.join("\n")).toContain("执行前必须获得用户明确审批");
  });

  it("keeps the old startup behavior when all embedding variables are absent", async () => {
    for (const name of ["EMBEDDING_ENDPOINT", "EMBEDDING_API_KEY", "EMBEDDING_MODEL"])
      vi.stubEnv(name, " ");
    const f = fixture();
    expect(await prepareToolDiscovery(f)).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(f.registry.get("searchTools")).toBeUndefined();
  });

  it("fails for partial configuration before registering a search tool", async () => {
    vi.stubEnv("EMBEDDING_MODEL", "");
    const f = fixture();
    await expect(prepareToolDiscovery(f)).rejects.toThrow("请完整设置");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(f.registry.get("searchTools")).toBeUndefined();
  });

  it("does not register searchTools or expose network details after an indexing error", async () => {
    fetchMock.mockRejectedValue(new Error("request URL containing fake-embedding-key"));
    const f = fixture();
    await expect(prepareToolDiscovery(f)).rejects.toThrow("工具向量索引初始化失败");
    expect(f.registry.get("searchTools")).toBeUndefined();
  });

  it("requires the Host search policy before contacting the embedding service", async () => {
    await expect(
      prepareToolDiscovery({ registry: fixture().registry, policyEngine: new PolicyEngine([]) }),
    ).rejects.toThrow("只读工具");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not overwrite an existing registered search tool", async () => {
    const f = fixture();
    const tool = defineTool({
      name: "searchTools",
      description: "existing",
      parameters: Type.Object({}),
      execute: () => null,
    });
    f.registry.register(tool);
    await expect(prepareToolDiscovery(f)).rejects.toThrow("不能重复装配");
    expect(f.registry.get("searchTools")).toBe(tool);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("Real provider and retriever boundaries", () => {
  it("rejects missing response vectors rather than returning a sparse array", async () => {
    fetchMock.mockResolvedValue(Response.json({ data: [{ index: 0, embedding: [1, 0] }] }));
    const provider = new HttpEmbeddingProvider({
      endpoint: process.env.EMBEDDING_ENDPOINT!,
      apiKey: "fake-key",
      model: "test",
    });
    await expect(provider.embed(["a", "b"])).rejects.toThrow("Missing embedding vectors");
  });

  it("filters eligible names before topK so unavailable tools cannot hide a valid match", async () => {
    const retriever = new SemanticToolRetriever({
      async embed(texts) {
        return texts.map((text) => (text.includes("工具名称：eligible") ? [0.8, 0.6] : [1, 0]));
      },
    });
    const cards: ToolKnowledge[] = [
      ...Array.from({ length: 12 }, (_, i) => `unavailable${i}`),
      "eligible",
    ].map((name) => ({
      name,
      description: "test",
      capabilities: [],
      useCases: [],
      limitations: [],
      inputSummary: "test",
      effect: "read",
    }));
    await retriever.build(cards);
    expect(
      (await retriever.search("query", { topK: 1, allowedToolNames: new Set(["eligible"]) })).map(
        (hit) => hit.name,
      ),
    ).toEqual(["eligible"]);
  });
});

describe("Runtime discovery check script (HTTP response mocked)", () => {
  it("runs the full HTTP embedding, semantic selection, schema loading and native tool execution chain", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await import("../scripts/check-tool-discovery.ts");
    expect(process.exitCode).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(console.log).toHaveBeenCalledWith("[ToolCall] searchTools");
    expect(console.log).toHaveBeenCalledWith("[ToolCall] echoText");
    expect(console.log).toHaveBeenCalledWith(
      "[Discovery] Runtime tool discovery check passed (3 scripted model rounds, 2 tool calls)",
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it("fails the check when semantic retrieval selects the wrong tool", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      return Response.json({
        data: input.map((text, index) => ({
          index,
          embedding: text.includes("工具名称：echoText") ? [0, 1] : [1, 0],
        })),
      });
    });
    await import("../scripts/check-tool-discovery.ts");
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalledWith("[ToolCall] echoText");
    expect(console.error).toHaveBeenCalledWith(
      "[Discovery] Runtime check failed at: semantic selection and schema loading",
    );
  });
});
