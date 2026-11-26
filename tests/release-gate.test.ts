import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  RELEASE_SUITES,
  assessSuite,
  fingerprintSource,
  releaseFailures,
  runQualityCheck,
  runReleaseGate,
  type ReleaseReport,
  type QualityReceipt,
} from "../src/eval/release.ts";
import type { EvalReport } from "../src/eval/types.ts";

const directories: string[] = [];
const quality: QualityReceipt = { command: "pnpm check", exitCode: 0, durationMs: 1 };
const reports = new Map<string, EvalReport>();
let initial: Awaited<ReturnType<typeof runReleaseGate>>;
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "silverlife-release-eval-"));
  directories.push(root);
  for (const directory of ["src", "scripts", "tests"]) await mkdir(path.join(root, directory));
  await writeFile(path.join(root, "src/probe.ts"), "export const value = 1;\n", "utf8");
  await writeFile(path.join(root, "package.json"), '{"private":true}\n', "utf8");
  return { root, output: path.join(root, "reports") };
}
const fromReports = async (spec: (typeof RELEASE_SUITES)[number]) =>
  structuredClone(reports.get(spec.suite)!);

beforeAll(async () => {
  const locations = await fixture();
  initial = await runReleaseGate({
    ...locations,
    qualityCheck: async (_root, logFile) => {
      expect(
        JSON.parse(await readFile(path.join(path.dirname(logFile), "release.json"), "utf8")).status,
      ).toBe("RUNNING");
      await writeFile(
        logFile,
        "Injected successful quality receipt; full command runs in the real CLI.\n",
        "utf8",
      );
      return quality;
    },
    runSuite: async (spec) => {
      const report = await spec.run();
      reports.set(spec.suite, structuredClone(report));
      return report;
    },
    onStage: () => {
      throw new Error("observer failure must not skip gate");
    },
  });
}, 20_000);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  for (const directory of directories) {
    const resolved = path.resolve(directory);
    if (
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !path.basename(resolved).startsWith("silverlife-release-eval-")
    )
      throw new Error("Unexpected release fixture path");
    await rm(resolved, { recursive: true, force: true });
  }
});

describe("H5.5 release gate", () => {
  it("runs all 138 real fault cases and persists fresh evidence for five required stages", async () => {
    expect(initial.report.status).toBe("PASS");
    expect(initial.report.suites.map((s) => s.id)).toEqual([
      "H5.1",
      "H5.2",
      "H5.3",
      "H5.4",
      "H5.5",
    ]);
    expect(initial.report.suites.reduce((sum, r) => sum + r.passedCases, 0)).toBe(138);
    expect(initial.report.sourceBefore.hash).toBe(initial.report.sourceAfter!.hash);
    for (const suite of initial.report.suites) {
      const report = JSON.parse(
        await readFile(path.join(initial.directory, suite.artifact!.json), "utf8"),
      );
      expect(report.results).toHaveLength(suite.expectedCases);
      expect(report.results.every((r: { checks: unknown[] }) => r.checks.length > 0)).toBe(true);
    }
    expect(
      JSON.parse(await readFile(path.join(initial.directory, "release.json"), "utf8")).status,
    ).toBe("PASS");
    expect(await readFile(path.join(initial.directory, "release.md"), "utf8")).toContain(
      "offline-engineering",
    );
  });

  it.each([
    "partial",
    "duplicate",
    "skipped",
    "dataset",
    "identity",
    "contradiction",
    "no-evidence",
    "false-pass",
    "strategy",
  ])("rejects invalid suite evidence: %s", (fault) => {
    const spec = RELEASE_SUITES[4];
    const report = structuredClone(reports.get(spec.suite)!);
    if (fault === "partial") report.results.pop();
    if (fault === "duplicate") report.results[1] = structuredClone(report.results[0]);
    if (fault === "skipped") report.skippedCaseIds.push("OB01");
    if (fault === "dataset") report.datasetHash = "invalid";
    if (fault === "identity") report.mode = "live";
    if (fault === "contradiction")
      report.results[0].checks!.push({
        id: "FALSE_EVIDENCE",
        passed: true,
        actual: 1,
        expected: 0,
      });
    if (fault === "no-evidence") report.results[0].checks = [];
    if (fault === "false-pass") report.results[0].failures.push("ACTUAL_FAILURE");
    if (fault === "strategy") report.results[0].strategy = "embedding";
    expect(assessSuite(spec, report).passed).toBe(false);
  });

  it.each([
    "missing-quality",
    "bad-quality",
    "missing-suite",
    "wrong-count",
    "changed-source",
    "running-source",
  ])("never approves incomplete release receipts: %s", (fault) => {
    const report: ReleaseReport = structuredClone(initial.report);
    if (fault === "missing-quality") delete report.quality;
    if (fault === "bad-quality") report.quality!.exitCode = 1;
    if (fault === "missing-suite") report.suites.pop();
    if (fault === "wrong-count")
      Object.assign(report.suites[0], { expectedCases: 1, observedCases: 1, passedCases: 1 });
    if (fault === "changed-source") report.sourceAfter!.hash = "changed";
    if (fault === "running-source") delete report.sourceAfter;
    expect(releaseFailures(report).length).toBeGreaterThan(0);
  });

  it("reports a failing quality check and does not reuse a previous PASS", async () => {
    const locations = await fixture();
    await mkdir(locations.output);
    await writeFile(path.join(locations.output, "old-pass.json"), '{"status":"PASS"}', "utf8");
    const result = await runReleaseGate({
      ...locations,
      qualityCheck: async () => ({ ...quality, exitCode: 1 }),
      runSuite: fromReports,
    });
    expect(result.report.status).toBe("FAIL");
    expect(result.report.failures).toContain("QUALITY_CHECK_FAILED");
    expect(result.report.suites).toHaveLength(5);
    expect(
      JSON.parse(await readFile(path.join(result.directory, "release.json"), "utf8")).status,
    ).toBe("FAIL");
  });

  it("detects source changes while ignoring .env, dist, logs and historical reports", async () => {
    const locations = await fixture();
    const before = await fingerprintSource(locations.root);
    await writeFile(path.join(locations.root, ".env"), "PRIVATE=value", "utf8");
    for (const directory of ["dist", "logs", "evals"]) {
      await mkdir(path.join(locations.root, directory));
      await writeFile(path.join(locations.root, directory, "ignored"), "private", "utf8");
    }
    expect((await fingerprintSource(locations.root)).hash).toBe(before.hash);
    await mkdir(path.join(locations.root, "web"));
    await writeFile(path.join(locations.root, "web/index.html"), "<html>UI</html>");
    expect((await fingerprintSource(locations.root)).hash).not.toBe(before.hash);
    const result = await runReleaseGate({
      ...locations,
      qualityCheck: async () => {
        await writeFile(path.join(locations.root, "src/probe.ts"), "changed\n", "utf8");
        return quality;
      },
      runSuite: fromReports,
    });
    expect(result.report.status).toBe("FAIL");
    expect(result.report.failures).toContain("SOURCE_CHANGED_OR_UNCONFIRMED");
  });

  it("fails one crashed stage without hiding remaining stage evidence or error bodies", async () => {
    const result = await runReleaseGate({
      ...(await fixture()),
      qualityCheck: async () => quality,
      runSuite: async (spec) => {
        if (spec.id === "H5.2") throw new Error("private-error-body");
        return fromReports(spec);
      },
    });
    expect(result.report.status).toBe("FAIL");
    expect(result.report.suites).toHaveLength(5);
    expect(result.report.suites[1].failures).toEqual(["SUITE_EXECUTION_OR_REPORT_FAILED"]);
    expect(await readFile(path.join(result.directory, "release.json"), "utf8")).not.toContain(
      "private-error-body",
    );
  });

  it("treats missing evidence artifacts as failure", async () => {
    let runDirectory = "";
    const result = await runReleaseGate({
      ...(await fixture()),
      qualityCheck: async (_root, logFile) => {
        runDirectory = path.dirname(logFile);
        return quality;
      },
      runSuite: async (spec) => {
        if (spec.id === "H5.5")
          await writeFile(path.join(runDirectory, spec.id), "blocked", "utf8");
        return fromReports(spec);
      },
    });
    expect(result.report.status).toBe("FAIL");
    expect(result.report.suites[4].passed).toBe(false);
  });

  it("runs bounded quality children, redacts diagnostic secrets and enforces the deadline", async () => {
    const { root } = await fixture();
    const cli = path.join(root, "quality.cjs");
    const log = path.join(root, "quality.log");
    await writeFile(cli, 'console.log("fixture-private-key");', "utf8");
    vi.stubEnv("npm_execpath", cli);
    vi.stubEnv("LLM_API_KEY", "fixture-private-key");
    expect((await runQualityCheck(root, log, 2000)).exitCode).toBe(0);
    expect(await readFile(log, "utf8")).not.toContain("fixture-private-key");
    await writeFile(cli, "setInterval(() => {}, 1000);", "utf8");
    expect(await runQualityCheck(root, log, 100)).toMatchObject({
      exitCode: 124,
      failure: "QUALITY_CHECK_TIMEOUT",
    });
  });

  it("exposes CLI help but rejects partial-release options", async () => {
    const cwd = path.resolve(import.meta.dirname, "..");
    const run = promisify(execFile);
    const result = await run(
      process.execPath,
      ["--import", "tsx", "scripts/check-release.ts", "--help"],
      { cwd, timeout: 10_000 },
    );
    expect(result.stdout).toContain("Partial runs cannot approve release");
    await expect(
      run(process.execPath, ["--import", "tsx", "scripts/check-release.ts", "--case", "OB01"], {
        cwd,
        timeout: 10_000,
      }),
    ).rejects.toMatchObject({ code: 1 });
  });
});
