import path from "node:path";
import { runObservability } from "../src/eval/observability.ts";
import { writeEvalReport } from "../src/eval/reporter.ts";

async function main() {
  let caseIds: string[] | undefined;
  let output = path.resolve("evals/observability/reports");
  const args = process.argv.slice(2).filter((value) => value !== "--");
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--help") {
      console.log('pnpm eval:observability [--case "OB01,OB04"] [--out DIRECTORY]');
      return;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error("Invalid observability option");
    if (flag === "--case") {
      caseIds = value.split(/[,\s]+/u).filter(Boolean);
      if (!caseIds.length) throw new Error("Empty observability case list");
    } else if (flag === "--out") output = path.resolve(value);
    else throw new Error("Invalid observability option");
  }
  console.log("[H5.5] Deterministic local Trace faults; no live API calls");
  const report = await runObservability({
    caseIds,
    onCase: (row) =>
      console.log(
        `[H5.5] ${row.caseId}: ${row.passed ? "PASS" : `FAIL (${row.failures.join(", ")})`}`,
      ),
  });
  const files = await writeEvalReport(report, output);
  const passed = report.results.filter((r) => r.passed).length;
  console.log(`[H5.5] ${passed}/${report.results.length} observability contracts passed`);
  console.log(`[H5.5] JSON: ${files.json}`);
  console.log(`[H5.5] Markdown: ${files.markdown}`);
  if (passed !== report.results.length) process.exitCode = 1;
}
await main().catch(() => {
  console.error(
    "[H5.5] Evaluation failed; check case IDs and output path. Use --help for options.",
  );
  process.exitCode = 1;
});
