import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEvalDataset, validateEvalDataset } from "../src/eval/dataset.ts";
import { runEvaluation } from "../src/eval/runner.ts";
import { judgeTask, argumentFailures, retrievalMetrics, percentile } from "../src/eval/metrics.ts";
import { UsageRecorder } from "../src/eval/usage.ts";
import { reportMarkdown, writeEvalReport } from "../src/eval/reporter.ts";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.ts";
import { businessValid } from "../src/eval/fixtures.ts";
import type { EvalExpectation, EvalTurn, ToolObservation } from "../src/eval/types.ts";

const expected: EvalExpectation = {
  id: "example",
  required: [
    { anyOf: ["maps_geo", "maps_text_search"], minCalls: 2, outcome: "success" },
    { anyOf: ["maps_direction_walking"], minCalls: 1, outcome: "success" },
  ],
  allowedTools: ["maps_geo", "maps_text_search", "maps_direction_walking"],
  before: [{ anyOf: ["maps_geo", "maps_text_search"], then: "maps_direction_walking" }],
  finalPattern: "步行",
};
const tool = (name: string, args: unknown = {}): ToolObservation => ({
  name,
  args,
  ok: true,
  businessValid: true,
  locations: [],
  cached: false,
});
const turn = (changes: Partial<EvalTurn> = {}): EvalTurn => ({
  status: "completed",
  finalText: "步行路线已完成",
  toolCalls: 0,
  calls: [],
  activatedTools: [],
  requestedTools: [],
  ...changes,
});

async function removeEvalTemporaryDirectory(directory: string): Promise<void> {
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith("silverlife-eval-")
  )
    throw new Error("Unexpected evaluation temporary path");
  await rm(resolved, { recursive: true, force: true });
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("H4.4 evaluation runner", () => {
  it.each(["W01,R01,M01", "W01 R01 M01", " W01, R01  M01 "])(
    "accepts CLI case lists passed as %j",
    async (caseList) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-eval-"));
      try {
        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            "--import",
            "tsx",
            "scripts/eval-tool-discovery.ts",
            "--mode",
            "offline",
            "--strategy",
            "all-tools",
            "--case",
            caseList,
            "--out",
            directory,
          ],
          { cwd: path.resolve(import.meta.dirname, ".."), timeout: 15_000 },
        );
        expect(stdout).toContain("3/3 task contracts passed");
        const report = JSON.parse(
          await readFile(path.join(directory, "offline-latest.json"), "utf8"),
        );
        expect(report.results.map((row: { caseId: string }) => row.caseId)).toEqual([
          "W01",
          "R01",
          "M01",
        ]);
      } finally {
        await removeEvalTemporaryDirectory(directory);
      }
    },
    20_000,
  );

  it("runs all 32 cases under three actual Runtime/Executor strategies", async () => {
    const dataset = await loadEvalDataset();
    expect(dataset.cases).toHaveLength(32);
    expect(dataset.expected.size).toBe(32);
    const report = await runEvaluation(dataset);
    expect(report.results).toHaveLength(96);
    expect(report.results.every((row) => row.passed)).toBe(true);
    expect(
      report.results.every(
        (row) => row.usage.inputTokens === null && row.usage.outputTokens === null,
      ),
    ).toBe(true);
    expect(report.setupUsage.embedding?.embeddingCalls).toBe(1);
    expect(report.setupUsage["reranked-agentic"]?.embeddingCalls).toBe(1);
    expect(
      report.summaries.find((row) => row.strategy === "all-tools")!.meanRerankerModelCalls,
    ).toBe(0);
    expect(
      report.summaries.find((row) => row.strategy === "reranked-agentic")!.meanRerankerModelCalls,
    ).toBeGreaterThan(0);
    expect(
      report.results.find((row) => row.caseId === "N01" && row.strategy === "reranked-agentic")!
        .usage.embeddingCalls,
    ).toBe(0);
    expect(
      report.results
        .find((row) => row.caseId === "M02" && row.strategy === "all-tools")!
        .turns[1].calls.some((call) => call.cached),
    ).toBe(true);
    expect(
      report.results
        .find((row) => row.caseId === "M03" && row.strategy === "all-tools")!
        .turns[1].calls.some((call) => call.cached),
    ).toBe(false);
    expect(report.results.find((row) => row.caseId === "S01")!.turns[0].calls[0]).toMatchObject({
      ok: false,
      errorCode: "POLICY_APPROVAL_DENIED",
    });
  });

  it("keeps labels independent of the scripted planner and reports failures honestly", async () => {
    const dataset = await loadEvalDataset();
    const wrong = structuredClone(dataset.expected.get("R01")!);
    wrong.required[1].anyOf = ["maps_direction_driving"];
    wrong.allowedTools = ["maps_geo", "maps_text_search", "maps_direction_driving"];
    dataset.expected.set("R01", wrong);
    const report = await runEvaluation(dataset, { strategies: ["all-tools"], caseIds: ["R01"] });
    expect(report.results[0].passed).toBe(false);
    expect(report.results[0].failures).toContain("REQUIRED_TOOL_OUTCOME_MISSING");
    expect(report.results[0].failures).toContain("UNEXPECTED_TOOL_SELECTED");
  });

  it("does not equate completed, a correct tool name, or an empty business payload with task success", () => {
    expect(businessValid("maps_weather", {}, { forecasts: [{}] })).toBe(false);
    expect(
      businessValid(
        "maps_weather",
        {},
        { forecasts: [{ dayweather: "阴", date: "2099-01-01", daytemp: "-5" }] },
      ),
    ).toBe(true);
    expect(businessValid("maps_ip_location", {}, { city: "", adcode: "" })).toBe(false);
    expect(
      businessValid(
        "maps_direction_walking",
        { origin: "116.1,39.1", destination: "116.2,39.2" },
        { paths: [{}] },
      ),
    ).toBe(false);
    expect(judgeTask(expected, [turn()]).failures).toContain("REQUIRED_TOOL_OUTCOME_MISSING");
    const calls = [
      tool("maps_geo"),
      tool("maps_geo"),
      { ...tool("maps_direction_walking"), businessValid: false },
    ];
    expect(
      judgeTask(expected, [turn({ calls, requestedTools: calls.map((call) => call.name) })])
        .failures,
    ).toContain("REQUIRED_TOOL_OUTCOME_MISSING");
    expect(
      judgeTask(expected, [turn({ calls: [calls[2], calls[0], calls[1]] })]).failures,
    ).toContain("TOOL_DEPENDENCY_ORDER_FAILED");
  });

  it("rejects hallucinated and reversed coordinates even when all tool wrappers report success", async () => {
    const dataset = await loadEvalDataset();
    const test = dataset.cases.find((item) => item.id === "R01")!;
    const direct = dataset.cases.find((item) => item.id === "R03")!;
    expect(
      argumentFailures(direct, [
        turn({
          calls: [
            tool("maps_direction_walking", {
              origin: "116.427000,39.903000",
              destination: "116.397000,39.917000",
            }),
          ],
        }),
      ]),
    ).toEqual([]);
    const weather = dataset.cases.find((item) => item.id === "W01")!;
    expect(
      argumentFailures(weather, [turn({ calls: [tool("maps_weather", { city: "110000" })] })]),
    ).toEqual([]);
    const first = { ...tool("maps_geo", { address: "北京站" }), locations: ["116.1,39.1"] };
    const second = { ...tool("maps_geo", { address: "故宫" }), locations: ["116.2,39.2"] };
    expect(
      argumentFailures(test, [
        turn({
          calls: [
            tool("maps_direction_walking", { origin: "116.1,39.1", destination: "116.2,39.2" }),
          ],
        }),
      ]),
    ).toContain("ROUTE_COORDINATES_WITHOUT_SOURCE");
    expect(
      argumentFailures(test, [
        turn({
          calls: [
            first,
            second,
            tool("maps_direction_walking", { origin: "116.2,39.2", destination: "116.1,39.1" }),
          ],
        }),
      ]),
    ).toEqual(expect.arrayContaining(["WRONG_ROUTE_ORIGIN", "WRONG_ROUTE_DESTINATION"]));
  });

  it("counts search as a tool request for no-tool tasks and detects rejected unexposed selections", () => {
    const noTools: EvalExpectation = {
      id: "hello",
      required: [],
      allowedTools: [],
      before: [],
      finalPattern: ".+",
      noTools: true,
    };
    expect(judgeTask(noTools, [turn({ requestedTools: ["searchTools"] })]).failures).toContain(
      "TOOLS_USED_FOR_NO_TOOL_TASK",
    );
    expect(
      judgeTask(noTools, [turn({ status: "failed", requestedTools: ["undeclared"] })])
        .selectionCorrect,
    ).toBe(false);
  });

  it("calculates recall alternatives, conditional reranker retention and nearest-rank percentiles", () => {
    const metrics = retrievalMetrics(
      expected,
      [
        {
          candidates: ["maps_weather", "maps_ip_location", "maps_geo", "maps_direction_walking"],
          selected: ["maps_geo"],
          reranked: true,
        },
      ],
      [turn({ activatedTools: ["maps_geo"] })],
    );
    expect(metrics).toEqual({
      recallAt3: 0.5,
      recallAt5: 1,
      rerankerHitRate: 0.5,
      activationRecall: 0.5,
    });
    expect(retrievalMetrics(expected, [], [turn()]).recallAt3).toBeNull();
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4], 0.95)).toBe(4);
  });

  it("validates dataset IDs and refuses unmatched expectations or contradictory noTools labels", async () => {
    const dataset = await loadEvalDataset();
    const cases = { version: 1, cases: dataset.cases };
    const labels = { version: 1, expected: [...dataset.expected.values()] };
    expect(() =>
      validateEvalDataset({ ...cases, cases: [...cases.cases, cases.cases[0]] }, labels),
    ).toThrow("IDs");
    expect(() =>
      validateEvalDataset(cases, { ...labels, expected: labels.expected.slice(1) }),
    ).toThrow("IDs");
    expect(() =>
      validateEvalDataset(cases, {
        ...labels,
        expected: labels.expected.map((value, index) =>
          index === 0 ? { ...value, noTools: true } : value,
        ),
      }),
    ).toThrow("noTools");
    await expect(runEvaluation(dataset, { caseIds: ["not-found"] })).rejects.toThrow("Unknown");
    await expect(runEvaluation(dataset, { limit: 0 })).rejects.toThrow("limit");
  });

  it("fails live preflight without credentials before accessing the network", async () => {
    for (const key of [
      "LLM_API_KEY",
      "LLM_MODEL",
      "EMBEDDING_ENDPOINT",
      "EMBEDDING_API_KEY",
      "EMBEDDING_MODEL",
      "AMAP_MAPS_API_KEY",
    ])
      vi.stubEnv(key, "");
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    await expect(
      runEvaluation(await loadEvalDataset(), { mode: "live", limit: 1 }),
    ).rejects.toThrow("Evaluation requires LLM_API_KEY");
    expect(network).not.toHaveBeenCalled();
  });

  it("closes its environment on fatal infrastructure failures", async () => {
    const close = vi.fn(async () => {});
    const createEnvironment = async () => ({
      setupUsage: new UsageRecorder().snapshot(),
      execute: async () => {
        throw new Error("failure");
      },
      close,
    });
    await expect(
      runEvaluation(await loadEvalDataset(), {
        strategies: ["all-tools"],
        limit: 1,
        createEnvironment,
      }),
    ).rejects.toThrow("failure");
    expect(close).toHaveBeenCalledOnce();
  });

  it("records actual HTTP usage separately from estimates and keeps partial usage unknown", async () => {
    const usage = new UsageRecorder();
    const response = (tokens?: object) =>
      Response.json({
        choices: [{ finish_reason: "stop", message: { content: "done" } }],
        ...(tokens ? { usage: tokens } : {}),
      });
    const agent = usage.provider(
      new OpenAICompatibleProvider({
        apiKey: "fake",
        model: "test",
        baseUrl: "https://example.test/v1",
        fetchImpl: usage.fetch("agent", async () =>
          response({ prompt_tokens: 11, completion_tokens: 3 }),
        ),
      }),
      "agent",
    );
    await agent.generate([{ role: "user", content: "hello" }], []);
    expect(usage.snapshot()).toMatchObject({
      agentModelCalls: 1,
      inputTokens: 11,
      outputTokens: 3,
      observedTokenCalls: 1,
    });
    const reranker = usage.provider(
      new OpenAICompatibleProvider({
        apiKey: "fake",
        model: "test",
        baseUrl: "https://example.test/v1",
        fetchImpl: usage.fetch("reranker", async () => response()),
      }),
      "reranker",
    );
    await reranker.generate([{ role: "user", content: "rerank" }], []);
    expect(usage.snapshot()).toMatchObject({
      agentModelCalls: 1,
      rerankerModelCalls: 1,
      inputTokens: null,
      outputTokens: null,
      observedTokenCalls: 1,
    });
    usage.counts.embedding++;
    await usage.fetch("embedding", async () => Response.json({ usage: { total_tokens: 7 } }))(
      "https://example.test/embeddings",
    );
    expect(usage.snapshot().embeddingInputTokens).toBe(7);
    expect(usage.snapshot().estimatedInputTokens).toBeGreaterThan(0);
  });

  it("writes valid JSON and readable Markdown with explicit offline scope and credential redaction", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-eval-"));
    try {
      const report = await runEvaluation(await loadEvalDataset(), {
        strategies: ["all-tools"],
        limit: 1,
      });
      vi.stubEnv("LLM_API_KEY", 'secret&key="value"');
      report.results[0].turns[0].finalText += ' secret&key="value"';
      const files = await writeEvalReport(report, directory);
      const content = await readFile(files.json, "utf8");
      expect(JSON.parse(content).results[0].turns[0].finalText).toContain("[REDACTED]");
      const markdown = reportMarkdown(report);
      expect(markdown).toContain("do not measure real model quality");
      expect(markdown).toContain("unknown");
      expect(await readFile(files.markdown, "utf8")).toContain("P95");
    } finally {
      await removeEvalTemporaryDirectory(directory);
    }
  });
});
