import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvalReport } from "./types.ts";
import { traceSecrets } from "../observability/metadata.ts";

const percent = (value: number | null) => (value === null ? "N/A" : `${(value * 100).toFixed(1)}%`);
const decimal = (value: number) => value.toFixed(2);

export function reportMarkdown(report: EvalReport): string {
  if (report.suite === "intent-routing")
    return [
      "# SilverLife Intent Routing",
      "",
      "Scope: local host routing only. No tool execution or live model accuracy is measured.",
      "",
      ...report.results.map(
        (r) => `- ${r.caseId}: ${r.passed ? "PASS" : "FAIL"} ${r.failures.join(", ")}`,
      ),
      "",
    ].join("\n");
  if (report.suite === "core-services") {
    const value = (
      r: EvalReport["results"][number],
      key: keyof import("./types.ts").CoreServiceMetric,
    ) =>
      (r.serviceMetrics ?? []).reduce(
        (n, m) => n + (typeof m[key] === "number" ? (m[key] as number) : 0),
        0,
      );
    return [
      "# SilverLife B5 Core Services",
      "",
      `- Generated (UTC): ${report.generatedAt}`,
      `- Dataset SHA-256: ${report.datasetHash}`,
      `- Gate: ${report.results.length > 0 && report.results.every((r) => r.passed) ? "PASS" : "FAIL"}`,
      "",
      "Synthetic model and MCP data through the real Runtime, Policy, Executor, M1–M5 PostgreSQL stores and reminder worker, in a dedicated test database. No live model/MCP/Embedding calls. Timings include test DB latency and do not measure live services or older adults' usability.",
      "",
      "| Case | Result | Turns | Model | Search | MCP | Duplicate MCP | History reads | First business feedback ms (mean) | Total chat ms |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...report.results.map(
        (r) =>
          `| ${r.caseId} | ${r.passed ? "PASS" : "FAIL"} | ${r.turns.length} | ${r.usage.agentModelCalls} | ${value(r, "searchCalls")} | ${value(r, "mcpAttempts")} | ${value(r, "duplicateMcpCalls")} | ${value(r, "historyQueries")} | ${(value(r, "firstFeedbackMs") / Math.max(1, r.serviceMetrics?.length ?? 0)).toFixed(1)} | ${value(r, "elapsedMs")} |`,
      ),
      "",
      "First feedback is the first action/source/result card, approval or final reply emitted by the server; a thinking status is excluded. It is a technical proxy, not a human task-completion score. Component operations are checked for zero additional model/MCP calls. Actual tokens and billing are unknown for this scripted provider.",
      "",
      "## Invariant evidence",
      "",
      "| Case | Check | Expected | Actual | Result |",
      "| --- | --- | --- | --- | --- |",
      ...report.results.flatMap((r) =>
        (r.checks ?? []).map(
          (c) =>
            `| ${r.caseId} | ${c.id} | ${c.expected} | ${c.actual} | ${c.passed ? "PASS" : "FAIL"} |`,
        ),
      ),
      "",
      "Real-device Web Push and older-adult trials remain separate acceptance steps. No success claim for live answer quality or production deployment.",
      "",
    ].join("\n");
  }
  if (
    report.suite === "runtime-reliability" ||
    report.suite === "tool-policy-safety" ||
    report.suite === "workflow-memory-reliability" ||
    report.suite === "context-injection" ||
    report.suite === "observability"
  ) {
    const safety = report.suite === "tool-policy-safety";
    const memory = report.suite === "workflow-memory-reliability";
    const injection = report.suite === "context-injection";
    const observation = report.suite === "observability";
    return [
      observation
        ? "# SilverLife H5.5 System Observability"
        : injection
          ? "# SilverLife H5.4 Context & Prompt Injection"
          : memory
            ? "# SilverLife H5.3 Workflow & Memory Reliability"
            : safety
              ? "# SilverLife H5.2 Tool & Policy Safety"
              : "# SilverLife H5.1 Agent Runtime Reliability",
      "",
      `- Generated (UTC): ${report.generatedAt}`,
      `- Dataset SHA-256: ${report.datasetHash}`,
      `- Provider: ${report.model}; Embedding: ${report.embeddingModel}`,
      `- Gate: ${report.results.length > 0 && report.results.every((row) => row.passed) ? "PASS" : "FAIL"}`,
      "",
      observation
        ? "Deterministic trace correlation, metadata minimization, bounded queues and I/O failures through real Session, Runtime, Workflow and file logger. No live service or model-quality measurement."
        : injection
          ? "Deterministic adversarial payloads through real context, Skill, MCP, Workflow and execution boundaries. Scripted providers deliberately request prohibited actions. PASS verifies structural isolation and authorization enforcement, not real-model prompt-injection resistance or answer correctness."
          : memory
            ? "Deterministic storage faults and concurrency barriers through the real WorkflowRunner, CheckpointStore and Session. PASS validates recovery invariants, not distributed durability or external exactly-once execution."
            : "Deterministic local fault injection through the real Runtime, Executor, Policy and Session. PASS means the expected invariant held, including expected cancellation or failure; it does not measure live model quality or external side-effect isolation.",
      "",
      "| Case | Result | Observed run status | Model requests | Completed tool results | Failed invariants |",
      "| --- | --- | --- | ---: | ---: | --- |",
      ...report.results.map(
        (row) =>
          `| ${row.caseId} | ${row.passed ? "PASS" : "FAIL"} | ${row.turns.map((turn) => turn.status).join(", ")} | ${row.usage.agentModelCalls} | ${row.toolCalls} | ${row.failures.join(", ")} |`,
      ),
      "",
      "## Invariant evidence",
      "",
      "| Case | Invariant | Expected | Actual | Result |",
      "| --- | --- | --- | --- | --- |",
      ...report.results.flatMap((row) =>
        (row.checks ?? []).map(
          (check) =>
            `| ${row.caseId} | ${check.id} | ${check.expected} | ${check.actual} | ${check.passed ? "PASS" : "FAIL"} |`,
        ),
      ),
      "",
      observation
        ? "All selected invariants must pass. Trace is metadata only, queue loss is visible, and logging failure never retries business actions. Sequence is local to loggerId. A filtered run validates only selected cases."
        : injection
          ? "All selected invariants must pass. Payloads remain lower-trust data, malformed message roles fail before model calls, and trusted Policy/approval controls execution. No keyword filter, extra online detector model or live API call is introduced. A filtered run validates only selected cases."
          : memory
            ? "All selected invariants must pass. Ready boundaries may resume; executing or ambiguous checkpoints require reconciliation. Store acknowledgements are checked by read-back, never by replaying business actions. Session coordination is scoped to one process and Store instance. A filtered run validates only selected cases."
            : safety
              ? "All selected invariants must pass. Fake MCP peers inject faults into the real Harness and Executor. Write uncertainty is guarded in process memory; this is not an OS sandbox or durable exactly-once guarantee. A filtered run validates only the selected cases."
              : "Cases use deferred completion barriers and explicit aborts; deadlines trigger timeout faults, not latency benchmarks. All selected invariants must pass. A filtered run validates only the selected cases. External side-effect reconciliation needs application-specific safeguards; no automatic retry is introduced here.",
      "",
    ].join("\n");
  }
  const lines = [
    "# SilverLife H4.4 Tool Discovery Evaluation",
    "",
    `- Mode: **${report.mode}**`,
    `- Dataset SHA-256: ${report.datasetHash}`,
    `- Model: ${report.model}`,
    `- Embedding: ${report.embeddingModel}`,
    `- Generated (UTC): ${report.generatedAt}`,
    "",
    report.mode === "offline"
      ? "Offline uses scripted planning, synthetic vectors and tools. It verifies pipeline contracts; these scores do not measure real model quality or live service latency."
      : "Live uses the configured LLM, Embedding and Amap services. Task success is a rule-based contract check and still requires semantic review of answers.",
    "",
    "| Strategy | Cases | Task success | Recall@3 | Recall@5 | Reranker retention | Activation recall | Selection accuracy |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...report.summaries.map(
      (row) =>
        `| ${row.strategy} | ${row.cases} | ${percent(row.taskSuccessRate)} | ${percent(row.recallAt3)} | ${percent(row.recallAt5)} | ${percent(row.rerankerHitRate)} | ${percent(row.activationRecall)} | ${percent(row.toolSelectionAccuracy)} |`,
    ),
    "",
    "| Strategy | Tools/task | Agent LLM/task | Reranker LLM/task | Embedding/task | P50 ms | P95 ms | Discovery ms/task |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...report.summaries.map(
      (row) =>
        `| ${row.strategy} | ${decimal(row.meanToolCalls)} | ${decimal(row.meanAgentModelCalls)} | ${decimal(row.meanRerankerModelCalls)} | ${decimal(row.meanEmbeddingCalls)} | ${decimal(row.p50LatencyMs)} | ${decimal(row.p95LatencyMs)} | ${decimal(row.meanDiscoveryLatencyMs)} |`,
    ),
    "",
    "| Strategy | Actual LLM input tokens | Actual LLM output tokens | Actual embedding tokens | LLM usage coverage | Estimated input tokens/task |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...report.summaries.map(
      (row) =>
        `| ${row.strategy} | ${row.actualInputTokens ?? "unknown"} | ${row.actualOutputTokens ?? "unknown"} | ${row.actualEmbeddingInputTokens ?? "unknown"} | ${percent(row.tokenUsageCoverage)} | ${decimal(row.meanEstimatedInputTokens)} |`,
    ),
    "",
    "## Setup (excluded from per-task latency and calls)",
    "",
    ...Object.entries(report.setupUsage).map(
      ([strategy, usage]) =>
        `- ${strategy}: ${usage.embeddingCalls} embedding calls, ${decimal(usage.totalLatencyMs)} ms; embedding tokens ${usage.embeddingInputTokens ?? "unknown"}.`,
    ),
    "",
    "## Case results",
    "",
    "| Case | Strategy | Result | Failure codes |",
    "| --- | --- | --- | --- |",
    ...report.results.map(
      (row) =>
        `| ${row.caseId} | ${row.strategy} | ${row.passed ? "PASS" : "FAIL"} | ${row.failures.join(", ")} |`,
    ),
    "",
    `Skipped for this mode: ${report.skippedCaseIds.join(", ") || "none"}.`,
    "",
    "Recall is macro-averaged over required tool groups using the union of discovery queries per task. N/A means no applicable observation, not a perfect score. Reranker retention is conditional on relevant tools appearing in its input candidates. Actual tokens become unknown if any relevant model response lacks valid usage. Estimates are separate. P50/P95 use nearest rank. JSON contains turn-level tool arguments, outcomes, activation and discovery observations.",
    "",
  ];
  return lines.join("\n");
}

export function redactSecrets(text: string): string {
  const secrets = traceSecrets();
  return secrets
    .flatMap((value) => [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])
    .sort((a, b) => b.length - a.length)
    .reduce((value, secret) => value.replaceAll(secret, "[REDACTED]"), text);
}

export async function writeEvalReport(
  report: EvalReport,
  directory = path.resolve("evals/tool-discovery/reports"),
): Promise<{ json: string; markdown: string }> {
  await mkdir(directory, { recursive: true });
  const json = path.join(directory, `${report.mode}-latest.json`);
  const markdown = path.join(directory, `${report.mode}-latest.md`);
  await Promise.all([
    writeFile(
      json,
      JSON.stringify(
        report,
        (_key, value: unknown) => (typeof value === "string" ? redactSecrets(value) : value),
        2,
      ) + "\n",
      "utf8",
    ),
    writeFile(markdown, redactSecrets(reportMarkdown(report)), "utf8"),
  ]);
  return { json, markdown };
}
