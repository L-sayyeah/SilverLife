import { randomUUID } from "node:crypto";
import type { LLMProvider } from "../../llm/provider.ts";
import { runEvaluation } from "../runner.ts";
import { UsageRecorder } from "../usage.ts";
import { fingerprintSource } from "../release.ts";
import type { EvalDataset } from "../types.ts";
import { hashEvidence, loadAnswerDataset } from "./dataset.ts";
import { executeAnswerCase } from "./environment.ts";
import { checkAnswer } from "./rules.ts";
import { ANSWER_RUBRIC_VERSION, judgeAnswer } from "./judge.ts";
import type { AnswerMode, AnswerReport, AnswerRow } from "./types.ts";

export function selectReviews(rows: AnswerRow[], sampleSize: number, seed: string): void {
  for (const r of rows)
    r.reviewSelected =
      !r.rulesPassed ||
      r.judge.passed === false ||
      ["timeout", "invalid", "error"].includes(r.judge.status) ||
      (r.judge.status === "graded" &&
        (r.judge.passed === null ||
          ["grounding", "constraints", "readability"].some(
            (d) =>
              r.judge.dimensions?.[d as "grounding" | "constraints" | "readability"].score === 1,
          )));
  // Stratified, stable sampling of the remainder. Changing order does not change the sample.
  const remaining = rows
    .filter((r) => !r.reviewSelected)
    .sort((a, b) => hashEvidence([seed, a.id]).localeCompare(hashEvidence([seed, b.id])));
  const categories = [...new Set(remaining.map((r) => r.category))];
  let selected = 0;
  for (let i = 0; selected < sampleSize && i < remaining.length; i++) {
    for (const category of categories) {
      const row = remaining.filter((r) => r.category === category)[i];
      if (row && selected < sampleSize) {
        row.reviewSelected = true;
        selected++;
      }
    }
  }
}

export async function runAnswerEvaluation(
  options: {
    mode?: AnswerMode;
    caseIds?: string[];
    repetitions?: number;
    sampleSize?: number;
    timeoutMs?: number;
    judgeTimeoutMs?: number;
    judge?: boolean;
    provider?: LLMProvider;
    judgeProvider?: LLMProvider;
    onProgress?: (message: string) => void;
  } = {},
): Promise<AnswerReport> {
  const mode = options.mode ?? "offline",
    repetitions = options.repetitions ?? 1,
    sampleSize = options.sampleSize ?? 5;
  const timeoutMs = options.timeoutMs ?? 90_000,
    judgeTimeoutMs = options.judgeTimeoutMs ?? 30_000;
  if (
    !["offline", "model", "live"].includes(mode) ||
    !Number.isSafeInteger(repetitions) ||
    repetitions < 1 ||
    repetitions > 5 ||
    !Number.isSafeInteger(sampleSize) ||
    sampleSize < 0 ||
    sampleSize > 100 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 300_000 ||
    !Number.isSafeInteger(judgeTimeoutMs) ||
    judgeTimeoutMs < 1 ||
    judgeTimeoutMs > 120_000
  )
    throw new Error("ANSWER_EVAL_OPTIONS_INVALID");
  const data = await loadAnswerDataset();
  if (options.caseIds?.some((id) => !data.expected.has(id))) throw new Error("ANSWER_CASE_UNKNOWN");
  const selected = data.cases.filter((c) => !options.caseIds || options.caseIds.includes(c.id));
  if (!selected.length) throw new Error("ANSWER_CASES_EMPTY");
  const sourceHash = (await fingerprintSource(process.cwd())).hash;
  const expanded = selected.flatMap((c) =>
    Array.from({ length: repetitions }, (_, i) => ({
      id: `${c.id}-T${i + 1}`,
      base: c,
      trial: i + 1,
    })),
  );
  const byId = new Map(expanded.map((x) => [x.id, x]));
  const dataset: EvalDataset = {
    version: 1,
    cases: expanded.map((c) => ({
      id: c.id,
      category: c.base.category,
      scenario: "answer-quality",
      turns: c.base.turns,
      params: {},
      modes: ["offline", "live"],
    })),
    expected: new Map(
      expanded.map((c) => [
        c.id,
        { id: c.id, required: [], allowedTools: [], before: [], finalPattern: ".*" },
      ]),
    ),
  };
  const rows: AnswerRow[] = [];
  const execution = await runEvaluation(dataset, {
    mode: mode === "offline" ? "offline" : "live",
    strategies: ["all-tools"],
    metadata: {
      suite: "answer-quality",
      model: mode === "offline" ? "scripted-answer-v1" : (process.env.LLM_MODEL ?? "unknown"),
      embeddingModel: "none; fixed approved catalog",
    },
    createEnvironment: async () => ({
      setupUsage: new UsageRecorder().snapshot(),
      close: async () => {},
      execute: async (test) => {
        const item = byId.get(test.id)!;
        const captured = await executeAnswerCase(item.base, {
          mode,
          timeoutMs,
          ...(options.provider ? { provider: options.provider } : {}),
        });
        const checks = checkAnswer(data.expected.get(item.base.id)!, captured.snapshot);
        rows.push({
          id: item.id,
          caseId: item.base.id,
          trial: item.trial,
          category: item.base.category,
          checks,
          rulesPassed: checks.every((c) => c.passed) && !captured.execution.failure,
          snapshot: captured.snapshot,
          evidenceHash: hashEvidence(captured.snapshot),
          judge: { status: "skipped", total: null, passed: null, elapsedMs: 0 },
          reviewSelected: false,
        });
        return { ...captured.execution, checks };
      },
    }),
    judge: (_expected, e) => ({
      selectionCorrect: Boolean(e.checks?.length) && e.checks!.every((c) => c.passed),
      failures: (e.checks ?? []).filter((c) => !c.passed).map((c) => c.id),
    }),
    onCase: (r) => options.onProgress?.(`${r.caseId}: rules ${r.passed ? "PASS" : "FAIL"}`),
  });
  // Offline post-processing only: never installs a judge in ChatApplication or AgentRuntime.
  for (const row of rows)
    if (options.judge) {
      row.judge = await judgeAnswer(row.snapshot, {
        provider: options.judgeProvider,
        timeoutMs: judgeTimeoutMs,
      });
      options.onProgress?.(
        `${row.id}: judge ${row.judge.status}${row.judge.total !== null ? ` ${row.judge.total}/10` : " (unknown)"}`,
      );
    }
  const runId = randomUUID();
  selectReviews(rows, sampleSize, data.hash);
  return {
    version: 1,
    runId,
    generatedAt: new Date().toISOString(),
    mode,
    datasetHash: data.hash,
    sourceHash,
    sourceUnchanged: sourceHash === (await fingerprintSource(process.cwd())).hash,
    rubricVersion: ANSWER_RUBRIC_VERSION,
    model: execution.model,
    judgeModel: options.judge
      ? process.env.ANSWER_JUDGE_MODEL || process.env.LLM_MODEL || "injected-test-provider"
      : null,
    repetitions,
    execution,
    rows,
  };
}
