import path from "node:path";
import { loadProjectEnv } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { runEvaluation } from "../src/eval/runner.ts";
import { writeEvalReport } from "../src/eval/reporter.ts";
import { coreDataset, executeCoreCase } from "../tests/helpers/core-cases.ts";
import { UsageRecorder } from "../src/eval/usage.ts";
loadProjectEnv();
try {
  const config = readTestDatabaseOptions();
  console.log(
    "[B5] Synthetic model/MCP; real dedicated test PostgreSQL, Runtime, Policy and reminder worker.",
  );
  const report = await runEvaluation(coreDataset, {
    mode: "offline",
    strategies: ["all-tools"],
    metadata: {
      suite: "core-services",
      model: "scripted-core-services-v1",
      embeddingModel: "none",
    },
    createEnvironment: async () => ({
      setupUsage: new UsageRecorder().snapshot(),
      execute: async (test) => executeCoreCase(test.id, config),
      close: async () => {},
    }),
    judge: (_expected, execution) => ({
      selectionCorrect:
        !execution.failure &&
        Boolean(execution.checks?.length) &&
        execution.checks!.every((c) => c.passed),
      failures: (execution.checks ?? []).filter((c) => !c.passed).map((c) => c.id),
    }),
    onCase: (r) => console.log(`[B5] ${r.caseId}: ${r.passed ? "PASS" : "FAIL"}`),
  });
  const files = await writeEvalReport(report, path.resolve("evals/core-services/reports"));
  console.log(
    `[B5] ${report.results.filter((r) => r.passed).length}/${report.results.length}; Report: ${files.markdown}`,
  );
  if (report.results.some((r) => !r.passed)) process.exitCode = 1;
} catch {
  console.error("[B5] Evaluation could not complete. Check dedicated test database configuration.");
  process.exitCode = 1;
}
