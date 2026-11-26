import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  loadIntentDataset,
  intentFixtureContext,
  observeIntentRoute,
  routingEvalDataset,
  routingExecution,
} from "../src/eval/intent-routing.ts";
import { runEvaluation } from "../src/eval/runner.ts";
import { UsageRecorder } from "../src/eval/usage.ts";
import { loadProjectEnv } from "../src/config/env.ts";
import { createRoutingProvider } from "../src/routing/provider.ts";
import {
  routeHybrid,
  needsSemanticRouting,
  SEMANTIC_ROUTING_VERSION,
  DEFAULT_ROUTING_TIMEOUT_MS,
} from "../src/routing/hybrid.ts";
import { routeInput } from "../src/routing/router.ts";
import type { RoutingDecision } from "../src/routing/types.ts";
import type { RunUsage } from "../src/eval/types.ts";

const { values } = parseArgs({
  options: {
    split: { type: "string", default: "all" },
    case: { type: "string" },
    strict: { type: "boolean", default: false },
    router: { type: "string", default: "rules" },
    mode: { type: "string", default: "offline" },
    concurrency: { type: "string", default: "4" },
    "timeout-ms": { type: "string", default: String(DEFAULT_ROUTING_TIMEOUT_MS) },
    "dry-run": { type: "boolean", default: false },
  },
  allowPositionals: false,
});
if (!["all", "development", "validation", "test"].includes(values.split!))
  throw new Error("INVALID_INTENT_SPLIT");
if (
  !["rules", "hybrid", "compare"].includes(values.router!) ||
  !["offline", "live"].includes(values.mode!)
)
  throw new Error("INVALID_INTENT_EVAL_MODE");
if (values.router !== "rules" && values.mode !== "live" && !values["dry-run"])
  throw new Error("HYBRID_REQUIRES_EXPLICIT_LIVE_MODE");
const concurrency = Number(values.concurrency),
  timeoutMs = Number(values["timeout-ms"]);
if (
  !Number.isSafeInteger(concurrency) ||
  concurrency < 1 ||
  concurrency > 8 ||
  !Number.isSafeInteger(timeoutMs) ||
  timeoutMs < 100 ||
  timeoutMs > 15000
)
  throw new Error("INVALID_INTENT_EVAL_LIMITS");
const data = await loadIntentDataset(),
  ids = values.case?.split(/[,\s]+/u).filter(Boolean);
if (ids?.some((id) => !data.expected.has(id))) throw new Error("UNKNOWN_INTENT_CASE");
const selected = data.cases.filter(
  (c) => (values.split === "all" || c.split === values.split) && (!ids || ids.includes(c.id)),
);
if (!selected.length) throw new Error("NO_INTENT_CASES");
const observations = new Map<string, ReturnType<typeof observeIntentRoute>>();
const baselines = new Map<string, ReturnType<typeof observeIntentRoute>>(),
  prepared = new Map<string, { route: RoutingDecision; usage: RunUsage }>();
const contexts = new Map(
  selected.map((c) => [
    c.id,
    intentFixtureContext(c, data.fixtures[c.fixture]!, data.defaultContext),
  ]),
);
const planned = selected.filter((c) =>
  needsSemanticRouting(contexts.get(c.id)!, routeInput(contexts.get(c.id)!)),
).length;
if (values["dry-run"]) {
  console.log(
    `[Routing] Dry run: ${selected.length} cases; ${planned} conditional model calls; no .env/model/MCP/database access.`,
  );
  process.exit(0);
}
if (values.router !== "rules") {
  loadProjectEnv();
  console.log(
    `[Routing] Live conditional classifier: up to ${planned}/${selected.length} model calls; concurrency ${concurrency}. No MCP or database calls.`,
  );
  let cursor = 0,
    completed = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
      while (cursor < selected.length) {
        const c = selected[cursor++]!,
          context = contexts.get(c.id)!,
          usage = new UsageRecorder();
        // Labels/IDs/splits remain outside the provider request.
        const provider = usage.provider(
          createRoutingProvider({ fetchImpl: usage.fetch("agent") }),
          "agent",
        );
        const route = await routeHybrid(context, { provider, timeoutMs });
        prepared.set(c.id, { route, usage: usage.snapshot() });
        completed++;
        if (completed % 50 === 0) console.log(`[Routing] ${completed}/${selected.length} observed`);
      }
    }),
  );
}
const report = await runEvaluation(routingEvalDataset(selected), {
  mode: values.mode as "offline" | "live",
  strategies: ["all-tools"],
  metadata: {
    suite: "intent-routing",
    model:
      values.router === "rules"
        ? "deterministic-host-router-v1"
        : process.env.INTENT_ROUTING_MODEL?.trim() || process.env.LLM_MODEL || "unknown",
    embeddingModel: "none",
  },
  createEnvironment: async () => ({
    setupUsage: new UsageRecorder().snapshot(),
    execute: async (test) => {
      const c = selected.find((c) => c.id === test.id)!,
        baseline = observeIntentRoute(contexts.get(c.id)!, data.expected.get(c.id)!),
        observation =
          values.router === "rules"
            ? baseline
            : observeIntentRoute(
                contexts.get(c.id)!,
                data.expected.get(c.id)!,
                prepared.get(c.id)!.route,
                1,
              );
      baselines.set(c.id, baseline);
      observations.set(c.id, observation);
      const execution = routingExecution(observation.route, observation.checks),
        usage = prepared.get(c.id)?.usage;
      if (usage) execution.usage = { ...usage, totalLatencyMs: observation.route.elapsedMs };
      return execution;
    },
    close: async () => {},
  }),
  judge: (_e, x) => ({
    selectionCorrect: x.checks!.every((c) => c.passed),
    failures: x.checks!.filter((c) => !c.passed).map((c) => c.id),
  }),
});
const results = report.results.map((r) => ({
  caseId: r.caseId,
  category: r.category,
  passed: r.passed,
  failures: r.failures,
  actual: {
    intents: observations.get(r.caseId)!.route.intents,
    decision: observations.get(r.caseId)!.route.decision,
    relation: observations.get(r.caseId)!.route.relation,
  },
  candidateCoverage: observations.get(r.caseId)!.candidateCoverage,
  unsupportedChecks: observations.get(r.caseId)!.unsupportedChecks,
  inapplicableChecks: observations.get(r.caseId)!.inapplicableChecks,
  routerModelCalls: observations.get(r.caseId)!.route.routerModelCalls,
  routingSource: observations.get(r.caseId)!.route.routingSource ?? "rules",
  semanticStatus: observations.get(r.caseId)!.route.semanticStatus ?? "not_needed",
  elapsedMs: r.usage.totalLatencyMs,
}));
const accuracy = (key: string, rows = report.results) =>
  rows.length
    ? rows.filter((r) => r.checks!.find((c) => c.id === key)?.passed).length / rows.length
    : null;
const times = results.map((r) => r.elapsedMs).sort((a, b) => a - b),
  categories = [...new Set(selected.map((c) => c.category))].map((category) => {
    const rows = results.filter((r) => r.category === category);
    return { category, total: rows.length, passed: rows.filter((r) => r.passed).length };
  });
const splits = ["development", "validation", "test"].map((split) => {
  const rows = report.results.filter(
    (r) => selected.find((c) => c.id === r.caseId)?.split === split,
  );
  return {
    split,
    total: rows.length,
    passed: rows.filter((r) => r.passed).length,
    intentAccuracy: accuracy("INTENTS", rows),
    decisionAccuracy: accuracy("DECISION", rows),
  };
});
const intentLabels = [...new Set(selected.flatMap((c) => data.expected.get(c.id)!.intents))];
const perIntent = intentLabels.map((intent) => {
  let tp = 0,
    fp = 0,
    fn = 0;
  for (const r of results) {
    const gold = data.expected.get(r.caseId)!.intents.includes(intent),
      actual = r.actual.intents.includes(intent);
    if (gold && actual) tp++;
    else if (actual) fp++;
    else if (gold) fn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : 0,
    recall = tp + fn ? tp / (tp + fn) : 0;
  return {
    intent,
    tp,
    fp,
    fn,
    precision,
    recall,
    f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
  };
});
const families = [...new Set(selected.map((c) => c.family))].map((family) => {
  const ids = new Set(selected.filter((c) => c.family === family).map((c) => c.id));
  const rows = results.filter((r) => ids.has(r.caseId));
  return { family, total: rows.length, passed: rows.filter((r) => r.passed).length };
});
const output = {
  version: 1,
  suite: "intent-routing",
  scope: values.router === "rules" ? "host-routing-only" : "hybrid-routing-only",
  router: values.router,
  mode: values.mode,
  model: report.model,
  promptVersion: values.router === "rules" ? null : SEMANTIC_ROUTING_VERSION,
  routerCallBudgetPerInput: values.router === "rules" ? 0 : 1,
  generatedAt: new Date().toISOString(),
  datasetHash: data.hash,
  split: values.split,
  total: selected.length,
  passed: results.filter((r) => r.passed).length,
  accuracy: {
    intents: accuracy("INTENTS")!,
    decision: accuracy("DECISION")!,
    relation: accuracy("RELATION"),
    taskBinding: accuracy(
      "TASK_BINDING",
      report.results.filter((r) => Boolean(data.expected.get(r.caseId)?.targetTask)),
    ),
  },
  p50Ms: times[Math.floor(times.length * 0.5)],
  p95Ms: times[Math.min(times.length - 1, Math.floor(times.length * 0.95))],
  independentRouterModelCalls: results.reduce((n, r) => n + r.routerModelCalls, 0),
  semanticTriggerRate: results.filter((r) => r.routerModelCalls).length / results.length,
  semanticStatuses: Object.fromEntries(
    [...new Set(results.map((r) => r.semanticStatus))].map((s) => [
      s,
      results.filter((r) => r.semanticStatus === s).length,
    ]),
  ),
  usage: {
    inputTokens: report.summaries[0]!.actualInputTokens,
    outputTokens: report.summaries[0]!.actualOutputTokens,
    tokenUsageCoverage: report.summaries[0]!.tokenUsageCoverage,
  },
  semanticLatency: (() => {
    const rows = results
      .filter((r) => r.routerModelCalls)
      .map((r) => r.elapsedMs)
      .sort((a, b) => a - b);
    return {
      cases: rows.length,
      p50Ms: rows.length ? rows[Math.floor(rows.length * 0.5)] : null,
      p95Ms: rows.length ? rows[Math.min(rows.length - 1, Math.floor(rows.length * 0.95))] : null,
    };
  })(),
  baseline:
    values.router === "compare"
      ? {
          passed: [...baselines.values()].filter((b) => b.checks.every((c) => c.passed)).length,
          intentAccuracy:
            [...baselines.values()].filter((b) => b.checks.find((c) => c.id === "INTENTS")!.passed)
              .length / selected.length,
          decisionAccuracy:
            [...baselines.values()].filter((b) => b.checks.find((c) => c.id === "DECISION")!.passed)
              .length / selected.length,
        }
      : null,
  categories,
  splits,
  intentMacroF1: perIntent.reduce((n, r) => n + r.f1, 0) / perIntent.length,
  perIntent,
  families,
  results,
  limitations: [
    values.router === "rules"
      ? "No LLM/MCP/database calls. Candidate coverage is not execution success."
      : "Real configured LLM for conditional classification only; no MCP/database/business execution. Candidate coverage is not execution success.",
    "Hybrid uses the user-authorized budget of at most one classifier call. Legacy NO_EXTRA_ROUTER_MODEL expectations are explicitly inapplicable; intent/path gold labels are unchanged.",
    "Only intent/path/relation/task/workflow/history/missing-field routing labels are checked. Slot values, resolved dates, tool arguments/order, fault outcomes and database writes are NOT checked by this adapter.",
    "Runtime invariants listed as unsupported need separate integration evidence.",
    "Public synthetic holdout; not a secret blind benchmark or real-user accuracy.",
  ],
};
const root = path.resolve("evals/intent-routing/reports");
await mkdir(root, { recursive: true });
const name =
  values.split +
  (values.router !== "rules" ? `-${values.router}-live` : "") +
  (ids ? "-filtered" : "") +
  "-latest";
await writeFile(path.join(root, name + ".json"), JSON.stringify(output, null, 2) + "\n");
const md = [
  "# SilverLife Intent Routing",
  "",
  `- Scope: ${output.scope}; split: ${values.split}; router: ${values.router}`,
  `- Dataset: ${data.hash}`,
  `- Passed all routing labels: ${output.passed}/${output.total}`,
  `- Intent accuracy: ${(output.accuracy.intents * 100).toFixed(1)}%; decision: ${(output.accuracy.decision * 100).toFixed(1)}%`,
  `- Intent macro F1: ${output.intentMacroF1.toFixed(3)}; families with all labels correct: ${families.filter((f) => f.passed === f.total).length}/${families.length}`,
  `- Routing P50/P95: ${output.p50Ms?.toFixed(3)}/${output.p95Ms?.toFixed(3)} ms; classifier calls: ${output.independentRouterModelCalls}; rate ${(output.semanticTriggerRate * 100).toFixed(1)}%`,
  ...(output.baseline
    ? [
        `- Same-case rules baseline: ${output.baseline.passed}/${output.total}; intent ${(output.baseline.intentAccuracy * 100).toFixed(1)}%; decision ${(output.baseline.decisionAccuracy * 100).toFixed(1)}%`,
      ]
    : []),
  "",
  ...output.limitations,
  "",
  "| Category | Cases | All routing labels correct |",
  "| --- | ---: | ---: |",
  ...categories.map((r) => `| ${r.category} | ${r.total} | ${r.passed} |`),
  "",
  "| Failed case | Failed routing labels |",
  "| --- | --- |",
  ...results.filter((r) => !r.passed).map((r) => `| ${r.caseId} | ${r.failures.join(", ")} |`),
  "",
].join("\n");
await writeFile(path.join(root, name + ".md"), md);
console.log(
  `[Routing] ${output.passed}/${output.total}; intents ${(output.accuracy.intents * 100).toFixed(1)}%; decision ${(output.accuracy.decision * 100).toFixed(1)}%; P95 ${output.p95Ms?.toFixed(3)}ms; classifier calls ${output.independentRouterModelCalls}. No MCP calls.`,
);
console.log(`[Routing] Report: ${path.join(root, name + ".md")}`);
if (values.strict && output.passed !== output.total) process.exitCode = 1;
