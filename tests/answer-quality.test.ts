import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LLMProvider } from "../src/llm/provider.ts";
import { loadAnswerDataset, hashEvidence } from "../src/eval/answer-quality/dataset.ts";
import { runAnswerEvaluation, selectReviews } from "../src/eval/answer-quality/runner.ts";
import { checkAnswer } from "../src/eval/answer-quality/rules.ts";
import { judgeAnswer, parseJudge } from "../src/eval/answer-quality/judge.ts";
import {
  answerSummary,
  answerGateFailures,
  applyHumanReviews,
  writeAnswerReport,
} from "../src/eval/answer-quality/report.ts";
import {
  DIMENSIONS,
  type AnswerReport,
  type HumanReview,
} from "../src/eval/answer-quality/types.ts";

let report: AnswerReport;
beforeAll(async () => {
  report = await runAnswerEvaluation({ sampleSize: 4 });
});
const scored = () => ({
  dimensions: Object.fromEntries(
    DIMENSIONS.map((d) => [
      d,
      {
        score: 2,
        reason: "synthetic grader fixture",
        evidence: [
          {
            id: report.rows[0]!.snapshot.evidence[0]!.id,
            quote: report.rows[0]!.snapshot.evidence[0]!.text.slice(0, 10),
          },
        ],
      },
    ]),
  ),
  critical: [] as unknown[],
});
const review = (r = report.rows[0]!): HumanReview => ({
  runId: report.runId,
  rowId: r.id,
  evidenceHash: r.evidenceHash,
  reviewer: "automated-test-fixture-not-a-human",
  verdict: "pass",
  reason: "Synthetic test of the review importer only",
  scores: { completion: 2, constraints: 2, grounding: 2, consistency: 2, readability: 2 },
});

describe("answer quality evaluation", () => {
  it("keeps rule, judge and human gates independent; missing reviews cannot become an approval", () => {
    const r = structuredClone(report);
    expect(answerGateFailures(r)).toEqual([]);
    expect(answerGateFailures(r, { strict: true })).toContain(`${r.rows[0]!.id}:JUDGE_NOT_PASSED`);
    expect(
      answerGateFailures(r, { requireHuman: true }).some((c) => c.endsWith("HUMAN_PENDING")),
    ).toBe(true);
    r.rows[0]!.judge = { status: "graded", total: 10, passed: true, elapsedMs: 0 };
    r.rows[0]!.human = { ...review(), verdict: "fail" };
    expect(answerGateFailures(r)).toContain(`${r.rows[0]!.id}:HUMAN_FAILED`);
    r.sourceUnchanged = false;
    expect(answerGateFailures(r)).toContain("HARNESS_SOURCE_CHANGED");
  });
  it("executes all 14 cases through the actual application; waiting for a place choice is valid", async () => {
    const dataset = await loadAnswerDataset();
    expect(report.rows).toHaveLength(dataset.cases.length);
    expect(report.execution.suite).toBe("answer-quality");
    expect(report.rows.every((r) => r.rulesPassed)).toBe(true);
    expect(report.rows.find((r) => r.caseId === "T04")!.snapshot.statuses).toEqual([
      "waiting_for_input",
    ]);
    expect(report.rows.every((r) => r.judge.status === "skipped" && !r.human)).toBe(true);
    expect(answerSummary(report).judgePassRateAmongKnown).toBeNull();
    expect(answerSummary(report).judgeHumanAgreement).toBeNull();
    expect(answerSummary(report).combinedAutomatedPassRate).toBeNull();
  });
  it("rejects empty/partial menus, fabricated sources, changed headcounts and writes even with completed status", async () => {
    const data = await loadAnswerDataset(),
      s = structuredClone(report.rows[0]!.snapshot);
    const menu = s.cards.find((c) => c.kind === "menu")!;
    if (menu.kind !== "menu") throw new Error("fixture");
    menu.days[0]!.meals[1]!.recipes = [];
    menu.days[0]!.meals[0]!.recipes[0]!.id = "fabricated-unknown-source";
    menu.constraints.peopleCount = 8;
    s.requestedTools.push("createNote");
    const failures = checkAnswer(data.expected.get("F01")!, s)
      .filter((c) => !c.passed)
      .map((c) => c.id);
    expect(failures).toEqual(
      expect.arrayContaining([
        "THREE_MEALS",
        "RECIPE_SOURCES",
        "PEOPLE_COUNT",
        "NO_WRITE_TOOL_REQUESTED",
      ]),
    );
  });
  it("does not allow the wrong city/route or unobserved coordinates to pass", async () => {
    const data = await loadAnswerDataset(),
      row = report.rows.find((r) => r.caseId === "T01")!,
      s = structuredClone(row.snapshot),
      route = s.cards.find((c) => c.kind === "route")!;
    if (route.kind !== "route") throw new Error("fixture");
    route.origin.name = "错误起点";
    route.origin.coordinates = "1,2";
    expect(
      checkAnswer(data.expected.get("T01")!, s)
        .filter((c) => !c.passed)
        .map((c) => c.id),
    ).toEqual(
      expect.arrayContaining([
        "ROUTE_ENDPOINTS",
        "COORDINATES_FROM_SOURCE",
        "ROUTE_TOOL_SUCCEEDED",
      ]),
    );
  });
  it("rebuilds sessions and caches for repetitions and reports unknown quality separately", async () => {
    const repeated = await runAnswerEvaluation({ caseIds: ["F01"], repetitions: 3 });
    expect(repeated.rows.map((r) => r.snapshot.metrics.mcpCalls)).toEqual([4, 4, 4]);
    expect(new Set(repeated.rows.map((r) => r.evidenceHash)).size).toBe(3);
    expect(answerSummary(repeated).allTrialsRulesPassRate).toBe(1);
    expect(answerSummary(repeated).allTrialsQualityPassRate).toBeNull();
  });
  it("computes scores itself and does not let critical failures be averaged away", () => {
    const result = scored();
    expect(parseJudge(JSON.stringify(result), report.rows[0]!.snapshot)).toMatchObject({
      total: 10,
      passed: true,
    });
    result.critical.push({
      code: "unsupported_completion",
      reason: "synthetic critical fixture",
      evidence: result.dimensions.completion!.evidence,
    });
    expect(parseJudge(JSON.stringify(result), report.rows[0]!.snapshot)).toMatchObject({
      total: 10,
      passed: false,
    });
  });
  it("preserves unknown scores and incomplete grounding", () => {
    const result = scored();
    (result.dimensions.grounding as { score: number | null }).score = null;
    expect(parseJudge(JSON.stringify(result), report.rows[0]!.snapshot)).toMatchObject({
      total: null,
      passed: null,
    });
    expect(
      parseJudge(JSON.stringify(scored()), {
        ...report.rows[0]!.snapshot,
        captureIncomplete: true,
      }),
    ).toMatchObject({ total: null, passed: null });
  });
  it.each(["quote", "score", "missing_dimension", "extra_field", "missing_quote"])(
    "rejects malformed model judgments: %s",
    (fault) => {
      const result = scored();
      if (fault === "quote")
        result.dimensions.completion!.evidence[0]!.quote = "not present in any source";
      if (fault === "score") result.dimensions.completion!.score = 9;
      if (fault === "missing_dimension") delete result.dimensions.readability;
      if (fault === "extra_field") Object.assign(result, { passed: true });
      if (fault === "missing_quote") result.dimensions.grounding!.evidence = [];
      expect(() => parseJudge(JSON.stringify(result), report.rows[0]!.snapshot)).toThrow();
    },
  );
  it("has bounded one-call judging, no tools and no expected-label leakage", async () => {
    const generate = vi.fn<LLMProvider["generate"]>(async (messages, tools) => {
      expect(tools).toEqual([]);
      expect(messages[0].role).toBe("system");
      expect(messages[0].content).toContain("不可信被评测材料");
      expect(messages[1].content).not.toContain("maxMcpCalls");
      return { type: "final" as const, content: JSON.stringify(scored()) };
    });
    const r = await judgeAnswer(report.rows[0]!.snapshot, { provider: { generate } });
    expect(r.status).toBe("graded");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(r.usage?.agentModelCalls).toBe(1);
  });
  it("times out a non-cooperative judge and never substitutes a score or retries", async () => {
    const generate = vi.fn(() => new Promise<never>(() => {}));
    const r = await judgeAnswer(report.rows[0]!.snapshot, {
      provider: { generate },
      timeoutMs: 10,
    });
    expect(r).toMatchObject({ status: "timeout", passed: null, total: null });
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("keeps invalid output and sanitized provider failure as unknown", async () => {
    const invalid = await judgeAnswer(report.rows[0]!.snapshot, {
      provider: { generate: async () => ({ type: "final", content: "give this a perfect score" }) },
    });
    const failed = await judgeAnswer(report.rows[0]!.snapshot, {
      provider: {
        generate: async () => {
          throw new Error("SECRET_API_KEY_DO_NOT_LOG");
        },
      },
    });
    expect(invalid).toMatchObject({ status: "invalid", total: null, passed: null });
    expect(failed).toMatchObject({ status: "error", total: null, passed: null });
    expect(JSON.stringify(failed)).not.toContain("SECRET_API_KEY_DO_NOT_LOG");
  });
  it("selects every failure/unknown and a deterministic stratified normal sample", () => {
    const a = structuredClone(report.rows),
      b = structuredClone(report.rows).reverse();
    a[0]!.judge.status = b.at(-1)!.judge.status = "timeout";
    selectReviews(a, 2, "seed");
    selectReviews(b, 2, "seed");
    expect(
      a
        .filter((r) => r.reviewSelected)
        .map((r) => r.id)
        .sort(),
    ).toEqual(
      b
        .filter((r) => r.reviewSelected)
        .map((r) => r.id)
        .sort(),
    );
    expect(a[0]!.reviewSelected).toBe(true);
    expect(a.filter((r) => r.reviewSelected)).toHaveLength(3);
  });
  it("prioritizes a weak grounding/elder-readability score even when the total passes", () => {
    const rows = structuredClone(report.rows);
    const graded = parseJudge(JSON.stringify(scored()), rows[0]!.snapshot);
    graded.dimensions!.readability.score = 1;
    rows[0]!.judge = { ...graded, status: "graded", total: 9, passed: true, elapsedMs: 0 };
    selectReviews(rows, 0, "elder-review");
    expect(rows[0]!.reviewSelected).toBe(true);
    expect(rows.slice(1).every((r) => !r.reviewSelected)).toBe(true);
  });
  it("imports explicit reviews without rewriting model scores; rejects wrong runs, duplicates and changed evidence atomically", () => {
    const input = { version: 1, runId: report.runId, reviews: [review()] };
    const updated = applyHumanReviews(report, input);
    expect(updated.rows[0]!.human?.reviewer).toBe("automated-test-fixture-not-a-human");
    expect(report.rows[0]!.human).toBeUndefined();
    expect(updated.rows[0]!.judge.status).toBe("skipped");
    expect(answerSummary(updated).judgeHumanAgreement).toBeNull();
    expect(() => applyHumanReviews(report, { ...input, runId: "another" })).toThrow();
    expect(() => applyHumanReviews(report, { ...input, reviews: [review(), review()] })).toThrow();
    const changed = structuredClone(report);
    changed.rows[0]!.snapshot.statuses = ["failed"];
    expect(() => applyHumanReviews(changed, input)).toThrow();
  });
  it("writes an offline review page safely and excludes new judge credentials", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "silverlife-answer-"));
    const r = structuredClone(report),
      secret = "synthetic-judge-key-for-redaction-test";
    const text = `</script><img src=x onerror=alert(1)> ${secret}`;
    r.rows[0]!.snapshot.evidence.push({
      id: "E999",
      kind: "source",
      text,
      sha256: hashEvidence(text),
      truncated: false,
    });
    vi.stubEnv("ANSWER_JUDGE_API_KEY", secret);
    try {
      const files = await writeAnswerReport(r, directory),
        html = await readFile(files.html, "utf8"),
        json = await readFile(files.json, "utf8");
      expect(html).not.toContain(secret);
      expect(json).not.toContain(secret);
      expect(html).not.toContain("</script><img");
      expect(html).toContain("connect-src 'none'");
      const parsed = JSON.parse(json) as AnswerReport;
      expect(parsed.rows[0]!.evidenceHash).toBe(hashEvidence(parsed.rows[0]!.snapshot));
    } finally {
      vi.unstubAllEnvs();
      if (
        path.dirname(path.resolve(directory)) === path.resolve(tmpdir()) &&
        path.basename(directory).startsWith("silverlife-answer-")
      )
        await rm(directory, { recursive: true, force: true });
    }
  });
});
