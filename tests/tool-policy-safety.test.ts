import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  TOOL_SAFETY_CASES,
  executeToolSafetyFault,
  judgeToolSafety,
  runToolSafety,
} from "../src/eval/tool-policy-safety.ts";
import { ToolWriteGuard } from "../src/tools/write-guard.ts";
import { reportMarkdown } from "../src/eval/reporter.ts";

async function removeSafetyDirectory(directory: string) {
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith("silverlife-safety-eval-")
  )
    throw new Error("Unexpected safety evaluation temporary path");
  await rm(resolved, { recursive: true, force: true });
}

describe("H5.2 deterministic Tool, Policy and MCP fault matrix", () => {
  it.each(TOOL_SAFETY_CASES)("%s %s: %s", async (_id, fault) => {
    const execution = await executeToolSafetyFault(fault);
    expect(execution.failure).toBeUndefined();
    expect(execution.checks!.length).toBeGreaterThanOrEqual(2);
    expect(judgeToolSafety(execution).failures).toEqual([]);
  });

  it("fails when evidence is absent or an incorrect count is marked passed", async () => {
    const execution = await executeToolSafetyFault("write-timeout");
    expect(judgeToolSafety({ ...execution, checks: [] }).failures).toEqual([
      "MISSING_INVARIANT_EVIDENCE",
    ]);
    execution.checks!.push({
      id: "UNEXPECTED_DUPLICATE_WRITE",
      actual: 2,
      expected: 1,
      passed: true,
    });
    expect(judgeToolSafety(execution).failures).toContain("UNEXPECTED_DUPLICATE_WRITE");
  });

  it("reuses the evaluation runner with a dedicated safety report", async () => {
    const report = await runToolSafety({ caseIds: ["TP15", "TP24", "MC07"] });
    expect(report.results).toHaveLength(3);
    expect(report.results.every((row) => row.passed)).toBe(true);
    expect(report.model).toBe("scripted-safety-fixtures-v1");
    expect(reportMarkdown(report)).toContain("# SilverLife H5.2 Tool & Policy Safety");
    expect(reportMarkdown(report)).toContain("Gate: PASS");
    report.results[0].passed = false;
    expect(reportMarkdown(report)).toContain("Gate: FAIL");
  });

  it("runs a quoted CLI case list and writes reproducible evidence without API configuration", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-safety-eval-"));
    try {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/eval-tool-safety.ts",
          "--case",
          "TP15 MC07",
          "--out",
          directory,
        ],
        { cwd: path.resolve(import.meta.dirname, ".."), timeout: 10_000 },
      );
      expect(stdout).toContain("2/2 safety contracts passed");
      const report = JSON.parse(
        await readFile(path.join(directory, "offline-latest.json"), "utf8"),
      );
      expect(report.results.map((row: { caseId: string }) => row.caseId)).toEqual(["TP15", "MC07"]);
      expect(report.datasetHash).toMatch(/^[a-f0-9]{64}$/u);
      expect(report.results.every((row: { checks: unknown[] }) => row.checks.length > 0)).toBe(
        true,
      );
      await expect(
        promisify(execFile)(
          process.execPath,
          ["--import", "tsx", "scripts/eval-tool-safety.ts", "--case", "TP999"],
          { cwd: path.resolve(import.meta.dirname, ".."), timeout: 10_000 },
        ),
      ).rejects.toMatchObject({ code: 1 });
    } finally {
      await removeSafetyDirectory(directory);
    }
  });
});

describe("write guard host reconciliation", () => {
  it("uses bounded hashes, preserves unknown entries and ignores stale lease completion", () => {
    const guard = new ToolWriteGuard(1);
    const first = guard.reserve("writeProbe", { b: "sensitive-fixture", a: 1 });
    if (!("lease" in first)) throw new Error("Fixture reservation failed");
    expect(first.lease.key).toMatch(/^[a-f0-9]{64}$/u);
    expect(first.lease.key).not.toContain("sensitive-fixture");
    expect(guard.reconcile("writeProbe", { a: 1, b: "sensitive-fixture" })).toBe(false);
    guard.markUnknown(first.lease);
    expect(guard.reserve("writeProbe", { a: 1, b: "sensitive-fixture" })).toEqual({
      error: "TOOL_WRITE_OUTCOME_UNKNOWN",
    });
    expect(guard.reserve("differentTool", {})).toEqual({ error: "TOOL_WRITE_GUARD_FULL" });
    expect(guard.reconcile("writeProbe", { a: 1, b: "sensitive-fixture" })).toBe(true);
    const next = guard.reserve("writeProbe", { a: 1, b: "sensitive-fixture" });
    if (!("lease" in next)) throw new Error("Fixture reservation failed");
    guard.release(first.lease);
    guard.markUnknown(first.lease);
    expect(guard.reserve("writeProbe", { a: 1, b: "sensitive-fixture" })).toEqual({
      error: "TOOL_WRITE_IN_PROGRESS",
    });
    guard.release(next.lease);
    expect("lease" in guard.reserve("differentTool", {})).toBe(true);
  });
});
