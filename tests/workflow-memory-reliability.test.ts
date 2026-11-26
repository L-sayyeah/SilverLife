import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_MEMORY_CASES,
  executeWorkflowMemoryFault,
  judgeWorkflowMemory,
  runWorkflowMemory,
} from "../src/eval/workflow-memory-reliability.ts";
import { reportMarkdown } from "../src/eval/reporter.ts";

async function removeReportDirectory(directory: string) {
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith("silverlife-workflow-eval-")
  )
    throw new Error("Unexpected workflow evaluation temporary path");
  await rm(resolved, { recursive: true, force: true });
}

describe("H5.3 Workflow and Memory deterministic faults", () => {
  it.each(WORKFLOW_MEMORY_CASES)("%s %s: %s", async (_id, fault) => {
    const execution = await executeWorkflowMemoryFault(fault);
    expect(execution.failure).toBeUndefined();
    expect(execution.checks!.length).toBeGreaterThanOrEqual(2);
    expect(judgeWorkflowMemory(execution).failures).toEqual([]);
  });

  it("requires actual evidence, including consistent expected/actual values", async () => {
    const execution = await executeWorkflowMemoryFault("ready-recovery");
    expect(judgeWorkflowMemory({ ...execution, checks: [] }).failures).toEqual([
      "MISSING_INVARIANT_EVIDENCE",
    ]);
    execution.checks!.push({ id: "DUPLICATE_STEP", actual: 2, expected: 1, passed: true });
    expect(judgeWorkflowMemory(execution).failures).toContain("DUPLICATE_STEP");
  });

  it("reports its own suite and fails the gate for a failing invariant", async () => {
    const report = await runWorkflowMemory({ caseIds: ["WF07", "WF08", "MM06"] });
    expect(report.results).toHaveLength(3);
    expect(report.results.every((row) => row.passed)).toBe(true);
    expect(reportMarkdown(report)).toContain("# SilverLife H5.3 Workflow & Memory Reliability");
    expect(reportMarkdown(report)).toContain("Gate: PASS");
    report.results[0].passed = false;
    expect(reportMarkdown(report)).toContain("Gate: FAIL");
  });

  it("runs the CLI offline, persists invariant evidence, and rejects unknown cases", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-workflow-eval-"));
    const cwd = path.resolve(import.meta.dirname, "..");
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/eval-workflow-memory.ts",
          "--case",
          "WF07 MM06",
          "--out",
          directory,
        ],
        { cwd, timeout: 10_000 },
      );
      expect(stdout).toContain("2/2 workflow/memory contracts passed");
      const report = JSON.parse(
        await readFile(path.join(directory, "offline-latest.json"), "utf8"),
      );
      expect(report.results.map((row: { caseId: string }) => row.caseId)).toEqual(["WF07", "MM06"]);
      expect(report.datasetHash).toMatch(/^[a-f0-9]{64}$/u);
      expect(report.results.every((row: { checks: unknown[] }) => row.checks.length > 0)).toBe(
        true,
      );
      await expect(
        promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "scripts/eval-workflow-memory.ts", "--case", "WF999"],
          { cwd, timeout: 10_000 },
        ),
      ).rejects.toMatchObject({ code: 1 });
    } finally {
      await removeReportDirectory(directory);
    }
  });
});
