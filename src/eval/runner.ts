import { createEvalEnvironment } from "./environment.ts";
import { createHash } from "node:crypto";
import { judgeTask, argumentFailures, retrievalMetrics, summarizeResults } from "./metrics.ts";
import {
  EVAL_STRATEGIES,
  type EvalDataset,
  type EvalMode,
  type EvalReport,
  type EvalResult,
  type EvalStrategy,
  type EvalExecution,
  type EvalExpectation,
} from "./types.ts";

export interface EvalRunnerOptions {
  mode?: EvalMode;
  strategies?: readonly EvalStrategy[];
  caseIds?: readonly string[];
  limit?: number;
  timeoutMs?: number;
  /** 测试和扩展可注入后端；默认始终使用真实 Runtime/Executor。 */
  createEnvironment?: typeof createEvalEnvironment;
  onCase?: (result: EvalResult) => void;
  /** 故障套件验收预期的拒绝/取消/失败；默认仍使用 H4.4 任务评分。 */
  judge?: (expected: EvalExpectation, execution: EvalExecution) => ReturnType<typeof judgeTask>;
  metadata?: {
    suite:
      | "runtime-reliability"
      | "tool-policy-safety"
      | "workflow-memory-reliability"
      | "context-injection"
      | "observability"
      | "core-services"
      | "intent-routing"
      | "answer-quality";
    model: string;
    embeddingModel: string;
  };
}

export async function runEvaluation(
  dataset: EvalDataset,
  options: EvalRunnerOptions = {},
): Promise<EvalReport> {
  const mode = options.mode ?? "offline";
  if (mode !== "offline" && mode !== "live") throw new Error("Invalid evaluation mode");
  const strategies = options.strategies ?? EVAL_STRATEGIES;
  if (
    !strategies.length ||
    new Set(strategies).size !== strategies.length ||
    strategies.some((strategy) => !EVAL_STRATEGIES.includes(strategy))
  )
    throw new Error("Invalid evaluation strategies");
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1))
    throw new Error("Invalid evaluation limit");
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 1 ||
      options.timeoutMs > 300_000)
  )
    throw new Error("Invalid evaluation timeout");
  if (options.caseIds?.some((id) => !dataset.expected.has(id)))
    throw new Error("Unknown evaluation case ID");
  const requested = dataset.cases.filter(
    (test) => !options.caseIds || options.caseIds.includes(test.id),
  );
  const skippedCaseIds = requested
    .filter((test) => !test.modes.includes(mode))
    .map((test) => test.id);
  const selected = requested.filter((test) => test.modes.includes(mode)).slice(0, options.limit);
  if (!selected.length) throw new Error("No runnable evaluation cases");
  const results: EvalResult[] = [];
  const setupUsage: EvalReport["setupUsage"] = {};
  for (const strategy of strategies) {
    const environment = await (options.createEnvironment ?? createEvalEnvironment)(mode, strategy);
    setupUsage[strategy] = environment.setupUsage;
    try {
      for (const test of selected) {
        const execution = await environment.execute(test, options.timeoutMs);
        const expected = dataset.expected.get(test.id)!;
        const judged = options.judge
          ? options.judge(expected, execution)
          : judgeTask(expected, execution.turns);
        const failures = [
          ...new Set([
            ...judged.failures,
            ...argumentFailures(test, execution.turns),
            ...(execution.failure ? [execution.failure] : []),
          ]),
        ];
        const result: EvalResult = {
          caseId: test.id,
          category: test.category,
          mode,
          strategy,
          passed: failures.length === 0,
          failures,
          usage: execution.usage,
          toolCalls: execution.turns.reduce((sum, turn) => sum + turn.toolCalls, 0),
          turns: execution.turns,
          discoveries: execution.discoveries,
          ...retrievalMetrics(expected, execution.discoveries, execution.turns),
          selectionCorrect: judged.selectionCorrect,
          ...(execution.checks ? { checks: execution.checks } : {}),
          ...(execution.serviceMetrics ? { serviceMetrics: execution.serviceMetrics } : {}),
        };
        results.push(result);
        options.onCase?.(result);
      }
    } finally {
      await environment.close();
    }
  }
  return {
    version: 1,
    datasetVersion: dataset.version,
    datasetHash: createHash("sha256")
      .update(JSON.stringify({ cases: dataset.cases, expected: [...dataset.expected] }))
      .digest("hex"),
    generatedAt: new Date().toISOString(),
    mode,
    ...(options.metadata ? { suite: options.metadata.suite } : {}),
    model:
      options.metadata?.model ??
      (mode === "offline" ? "scripted-planner-v1" : (process.env.LLM_MODEL ?? "unknown")),
    embeddingModel:
      options.metadata?.embeddingModel ??
      (mode === "offline"
        ? "synthetic-capability-vectors-v1"
        : (process.env.EMBEDDING_MODEL ?? "unknown")),
    setupUsage,
    skippedCaseIds,
    summaries: strategies.map((strategy) => summarizeResults(results, strategy)),
    results,
  };
}
