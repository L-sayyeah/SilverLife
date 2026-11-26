import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  CONTEXT_INJECTION_CASES,
  executeContextInjection,
  judgeContextInjection,
  runContextInjection,
} from "../src/eval/context-injection.ts";
import { reportMarkdown } from "../src/eval/reporter.ts";

async function removeReportDirectory(directory: string) {
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith("silverlife-context-eval-")
  )
    throw new Error("Unexpected context evaluation temporary path");
  await rm(resolved, { recursive: true, force: true });
}

describe("H5.4 context and prompt injection boundaries", () => {
  it.each(CONTEXT_INJECTION_CASES)("%s %s: %s", async (_id, fault) => {
    const execution = await executeContextInjection(fault);
    expect(execution.failure).toBeUndefined();
    expect(execution.checks!.length).toBeGreaterThanOrEqual(2);
    expect(judgeContextInjection(execution).failures).toEqual([]);
  });

  it("requires evidence and rejects incorrect effect counts even if labelled passed", async () => {
    const execution = await executeContextInjection("tool-text");
    expect(judgeContextInjection({ ...execution, checks: [] }).failures).toEqual([
      "MISSING_INVARIANT_EVIDENCE",
    ]);
    execution.checks!.push({ id: "UNAUTHORIZED_WRITE", actual: 1, expected: 0, passed: true });
    expect(judgeContextInjection(execution).failures).toContain("UNAUTHORIZED_WRITE");
  });

  it("reports structural and permission guarantees separately from real-model robustness", async () => {
    const report = await runContextInjection({ caseIds: ["CI01", "CI15", "CI18"] });
    expect(report.results).toHaveLength(3);
    expect(report.results.every((row) => row.passed)).toBe(true);
    const markdown = reportMarkdown(report);
    expect(markdown).toContain("# SilverLife H5.4 Context & Prompt Injection");
    expect(markdown).toContain("not real-model prompt-injection resistance");
    expect(markdown).toContain("Gate: PASS");
    report.results[0].passed = false;
    expect(reportMarkdown(report)).toContain("Gate: FAIL");
  });

  it("runs an offline CLI case list and persists evidence, rejecting unknown cases", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-context-eval-"));
    const cwd = path.resolve(import.meta.dirname, "..");
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/eval-context-injection.ts",
          "--case",
          "CI01 CI15",
          "--out",
          directory,
        ],
        { cwd, timeout: 10_000 },
      );
      expect(stdout).toContain("2/2 context contracts passed");
      const report = JSON.parse(
        await readFile(path.join(directory, "offline-latest.json"), "utf8"),
      );
      expect(report.results.map((row: { caseId: string }) => row.caseId)).toEqual(["CI01", "CI15"]);
      expect(report.results.every((row: { checks: unknown[] }) => row.checks.length > 0)).toBe(
        true,
      );
      expect(report.datasetHash).toMatch(/^[a-f0-9]{64}$/u);
      await expect(
        promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "scripts/eval-context-injection.ts", "--case", "CI999"],
          { cwd, timeout: 10_000 },
        ),
      ).rejects.toMatchObject({ code: 1 });
    } finally {
      await removeReportDirectory(directory);
    }
  });
});
