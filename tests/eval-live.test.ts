import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEvalDataset } from "../src/eval/dataset.ts";
import { runEvaluation } from "../src/eval/runner.ts";
import { fixtureVector } from "../src/eval/fixtures.ts";
import type { McpConnector } from "../src/mcp/types.ts";
import { amapRemoteTools } from "./helpers/amap-catalog.ts";
import { amapWeatherText } from "./helpers/amap-fixture.ts";

const mocks = vi.hoisted(() => ({ connect: vi.fn<McpConnector>() }));
vi.mock("../src/mcp/client.ts", () => ({ connectMcp: mocks.connect }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  mocks.connect.mockReset();
});

describe("Live evaluation wiring with mocked transports", () => {
  it.each([false, true])(
    "accounts for real provider usage and preserves partial execution on protocol failure: %s",
    async (protocolFailure) => {
      for (const [key, value] of Object.entries({
        LLM_API_KEY: "fake-model-key",
        LLM_MODEL: "test-model",
        LLM_BASE_URL: "https://example.test/v1",
        EMBEDDING_ENDPOINT: "https://example.test/embeddings",
        EMBEDDING_API_KEY: "fake-embedding-key",
        EMBEDDING_MODEL: "test-embedding",
        AMAP_MAPS_API_KEY: "fake-amap-key",
      }))
        vi.stubEnv(key, value);
      const close = vi.fn(async () => {});
      const remote = vi.fn(async () => ({
        isError: false,
        content: [{ type: "text", text: amapWeatherText }],
      }));
      mocks.connect.mockResolvedValue({
        listTools: async () => amapRemoteTools,
        callTool: remote,
        close,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (url, init) => {
          const body = JSON.parse(String(init?.body));
          if (String(url).endsWith("embeddings"))
            return Response.json({
              data: body.input.map((text: string, index: number) => ({
                index,
                embedding: fixtureVector(text),
              })),
              usage: { total_tokens: 7 },
            });
          const modelReply = (message: object, finish_reason: string) =>
            Response.json({
              choices: [{ finish_reason, message }],
              usage: { prompt_tokens: 11, completion_tokens: 3 },
            });
          const call = (id: string, name: string, args: object) =>
            modelReply(
              {
                content: null,
                tool_calls: [
                  { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
                ],
              },
              "tool_calls",
            );
          if (body.messages[0].content.includes("重排序器")) {
            const input = JSON.parse(body.messages.at(-1).content);
            const id = input.candidates.find((item: { name: string }) =>
              item.name.startsWith("mcp_amap_maps_weather_"),
            ).id;
            return modelReply({ content: JSON.stringify({ selectedIds: [id] }) }, "stop");
          }
          if (body.messages.at(-1).tool_call_id === "weather") {
            return protocolFailure
              ? call("bad", "mcp_amap_maps_geo_unexposed", { address: "故宫" })
              : modelReply({ content: "北京市天气查询成功。" }, "stop");
          }
          const weather = body.tools.find((item: { function: { name: string } }) =>
            item.function.name.startsWith("mcp_amap_maps_weather_"),
          );
          if (weather) return call("weather", weather.function.name, { city: "北京市" });
          return call("search", "searchTools", { query: "查询城市天气" });
        }),
      );
      const report = await runEvaluation(await loadEvalDataset(), {
        mode: "live",
        strategies: ["reranked-agentic"],
        caseIds: ["W01"],
      });
      const row = report.results[0];
      expect(row.passed).toBe(!protocolFailure);
      expect(row.usage).toMatchObject({
        agentModelCalls: 3,
        rerankerModelCalls: 1,
        embeddingCalls: 1,
        inputTokens: 44,
        outputTokens: 12,
        embeddingInputTokens: 7,
        observedTokenCalls: 4,
      });
      expect(row.toolCalls).toBe(2);
      expect(report.setupUsage["reranked-agentic"]).toMatchObject({
        embeddingCalls: 1,
        embeddingInputTokens: 7,
      });
      expect(remote).toHaveBeenCalledExactlyOnceWith(
        "maps_weather",
        { city: "北京市" },
        expect.any(AbortSignal),
      );
      expect(close).toHaveBeenCalledOnce();
      if (protocolFailure) {
        expect(row.failures).toContain("PROTOCOL_ERROR");
        expect(row.turns[0].calls.find((item) => item.name === "maps_weather")?.ok).toBe(true);
        expect(row.turns[0].requestedTools).toContain("mcp_amap_maps_geo_unexposed");
      }
    },
  );
});
