import path from "node:path";
import { runToolSafety } from "../src/eval/tool-policy-safety.ts";
import { writeEvalReport } from "../src/eval/reporter.ts";

async function main() {
  let caseIds: string[] | undefined;
  let output = path.resolve("evals/tool-policy-safety/reports");
  const args = process.argv.slice(2).filter((value) => value !== "--");
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--help") {
      console.log('pnpm eval:safety [--case "TP15,MC07"] [--out DIRECTORY]');
      return;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new Error("Invalid safety evaluation option");
    if (flag === "--case") {
      caseIds = value.split(/[,\s]+/u).filter(Boolean);
      if (!caseIds.length) throw new Error("Invalid safety case list");
    } else if (flag === "--out") output = path.resolve(value);
    else throw new Error("Invalid safety evaluation option");
  }
  console.log("[H5.2] Local deterministic Tool/Policy/MCP faults; no live API calls");
  const report = await runToolSafety({
    caseIds,
    onCase: (row) =>
      console.log(
        `[H5.2] ${row.caseId}: ${row.passed ? "PASS" : `FAIL (${row.failures.join(", ")})`}`,
      ),
  });
  const files = await writeEvalReport(report, output);
  const passed = report.results.filter((row) => row.passed).length;
  console.log(`[H5.2] ${passed}/${report.results.length} safety contracts passed`);
  console.log(`[H5.2] JSON: ${files.json}`);
  console.log(`[H5.2] Markdown: ${files.markdown}`);
  if (passed !== report.results.length) process.exitCode = 1;
}

await main().catch(() => {
  console.error(
    "[H5.2] Evaluation failed; check case IDs and output path. Use --help for options.",
  );
  process.exitCode = 1;
});
