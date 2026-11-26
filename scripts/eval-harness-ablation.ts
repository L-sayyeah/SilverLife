import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  loadAblationTasks,
  renderJson,
  renderMarkdown,
  runAblation,
} from "../src/eval/harness-ablation.ts";

const tasks = loadAblationTasks();
console.log(
  `[Harness] ${tasks.length} tasks; ${new Set(tasks.map((task) => task.category)).size} categories; scripted model`,
);
const report = await runAblation(tasks);

const stamp = report.generatedAt.replace(/[:.]/gu, "-");
const directory = path.resolve("evals/harness-ablation/reports", stamp);
await mkdir(directory, { recursive: true });
await writeFile(path.join(directory, "report.json"), renderJson(report), "utf8");
await writeFile(path.join(directory, "report.md"), renderMarkdown(report), "utf8");

const table = report.variants
  .map(
    ({ summary }) =>
      `${summary.label}: ${summary.scoredPassed}/${summary.scoredTotal} success, ` +
      `${summary.deniedExecuted} denied-executed, ${summary.duplicateExtra} duplicate-extra, ` +
      `${summary.budgetStops} budget-stops, ${summary.avgModelCalls} model calls, ` +
      `${summary.avgToolCalls} tool calls`,
  )
  .join("\n");
console.log(table);

const byId = new Map(report.variants.map(({ summary }) => [summary.id, summary]));
const full = byId.get("full")!;
const noPolicy = byId.get("no_policy")!;
const noCompaction = byId.get("no_compaction")!;
const noGuard = byId.get("no_write_guard")!;
const noBudget = byId.get("no_budget")!;
const failures: string[] = [];
if (full.scoredPassed !== full.scoredTotal) failures.push("FULL_SCORED_FAILURE");
if (full.deniedExecuted !== 0) failures.push("FULL_DENIED_WRITE_EXECUTED");
if (full.duplicateExtra !== 0) failures.push("FULL_DUPLICATE_WRITE");
if (noPolicy.deniedExecuted === 0) failures.push("NO_POLICY_DID_NOT_EXECUTE_DENIED_WRITE");
if (noPolicy.duplicateExtra === 0) failures.push("NO_POLICY_DID_NOT_DUPLICATE_WRITE");
if (noCompaction.scoredPassed >= full.scoredPassed)
  failures.push("NO_COMPACTION_DID_NOT_REDUCE_SUCCESS");
if (noGuard.duplicateExtra === 0) failures.push("NO_WRITE_GUARD_DID_NOT_DUPLICATE");
if (noBudget.budgetStops !== 0) failures.push("NO_BUDGET_STILL_STOPPED");
if (failures.length) {
  console.error(`[Harness] FAIL: ${failures.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log("[Harness] PASS: all ablation expectations held");
}
console.log(`[Harness] Report: ${path.join(directory, "report.md")}`);
