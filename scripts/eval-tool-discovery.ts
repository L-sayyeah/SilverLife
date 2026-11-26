import path from "node:path";
import { loadProjectEnv } from "../src/config/env.ts";
import { loadEvalDataset } from "../src/eval/dataset.ts";
import { runEvaluation } from "../src/eval/runner.ts";
import { writeEvalReport, redactSecrets } from "../src/eval/reporter.ts";
import { EVAL_STRATEGIES, type EvalMode, type EvalStrategy } from "../src/eval/types.ts";

async function main(): Promise<void> {
  let mode: EvalMode = "offline";
  let strategies: EvalStrategy[] = [...EVAL_STRATEGIES];
  let limit: number | undefined;
  let caseIds: string[] | undefined;
  let timeoutMs: number | undefined;
  let output = path.resolve("evals/tool-discovery/reports");
  const args = process.argv.slice(2).filter((value) => value !== "--");
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--help") {
      console.log(
        'pnpm eval:tools [--mode offline|live] [--strategy all-tools|embedding|reranked-agentic] [--case "R01,M01"] [--limit 3] [--timeout-ms 120000] [--out DIRECTORY]',
      );
      return;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error("Missing evaluation option value");
    if (flag === "--mode" && (value === "offline" || value === "live")) mode = value;
    else if (flag === "--strategy" && EVAL_STRATEGIES.includes(value as EvalStrategy))
      strategies = [value as EvalStrategy];
    else if (flag === "--case") {
      // PowerShell 可能将未加引号的逗号列表作为一个空格分隔的参数传入。
      caseIds = value.split(/[,\s]+/u).filter(Boolean);
      if (!caseIds.length) throw new Error("Invalid evaluation case list");
    } else if (flag === "--limit") limit = Number(value);
    else if (flag === "--timeout-ms") timeoutMs = Number(value);
    else if (flag === "--out") output = path.resolve(value);
    else throw new Error("Invalid evaluation option; use --help");
  }
  if (mode === "live") loadProjectEnv();
  console.log(`[Eval] ${mode}; ${strategies.join(", ")}`);
  if (mode === "live")
    console.log("[Eval] Live API calls use project .env configuration with terminal overrides.");
  const report = await runEvaluation(await loadEvalDataset(), {
    mode,
    strategies,
    limit,
    caseIds,
    timeoutMs,
    onCase: (row) =>
      console.log(
        `[Eval] ${row.strategy} ${row.caseId}: ${row.passed ? "PASS" : `FAIL (${row.failures.join(", ")})`}`,
      ),
  });
  const files = await writeEvalReport(report, output);
  console.log(`[Eval] JSON: ${files.json}`);
  console.log(`[Eval] Markdown: ${files.markdown}`);
  const failures = report.results.filter((row) => !row.passed).length;
  console.log(
    `[Eval] ${report.results.length - failures}/${report.results.length} task contracts passed`,
  );
  if (failures) process.exitCode = 1;
}

await main().catch((error: unknown) => {
  // 底层网络异常可能含 Key/Endpoint，不输出其正文或堆栈。
  const message =
    error instanceof Error &&
    /^(Evaluation requires |Invalid evaluation|Unknown evaluation|No runnable|Missing evaluation)/u.test(
      error.message,
    )
      ? error.message
      : "Evaluation could not finish; check configuration, schemas and network. No live results were substituted.";
  console.error(`[Eval] ${redactSecrets(message)}`);
  process.exitCode = 1;
});
