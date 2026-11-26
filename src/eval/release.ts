import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { runRuntimeReliability, runtimeFaultDataset } from "./runtime-reliability.ts";
import { runToolSafety, toolSafetyDataset } from "./tool-policy-safety.ts";
import { runWorkflowMemory, workflowMemoryDataset } from "./workflow-memory-reliability.ts";
import { runContextInjection, contextInjectionDataset } from "./context-injection.ts";
import { runObservability, observabilityDataset } from "./observability.ts";
import { writeEvalReport, redactSecrets } from "./reporter.ts";
import type { EvalDataset, EvalReport } from "./types.ts";

const datasetHash = (dataset: EvalDataset) =>
  createHash("sha256")
    .update(JSON.stringify({ cases: dataset.cases, expected: [...dataset.expected] }))
    .digest("hex");
export const RELEASE_SUITES = [
  {
    id: "H5.1",
    suite: "runtime-reliability",
    dataset: runtimeFaultDataset,
    run: runRuntimeReliability,
  },
  { id: "H5.2", suite: "tool-policy-safety", dataset: toolSafetyDataset, run: runToolSafety },
  {
    id: "H5.3",
    suite: "workflow-memory-reliability",
    dataset: workflowMemoryDataset,
    run: runWorkflowMemory,
  },
  {
    id: "H5.4",
    suite: "context-injection",
    dataset: contextInjectionDataset,
    run: runContextInjection,
  },
  { id: "H5.5", suite: "observability", dataset: observabilityDataset, run: runObservability },
] as const;
export interface SourceFingerprint {
  hash: string;
  files: Array<{ path: string; sha256: string }>;
}
export interface QualityReceipt {
  command: "pnpm check";
  exitCode: number;
  durationMs: number;
  failure?: string;
}
export interface SuiteReceipt {
  id: string;
  suite: string;
  expectedCases: number;
  observedCases: number;
  passedCases: number;
  failures: string[];
  passed: boolean;
  artifact?: { json: string; markdown: string };
}
export interface ReleaseReport {
  version: 1;
  scope: "offline-engineering";
  status: "PASS" | "FAIL" | "RUNNING";
  startedAt: string;
  generatedAt: string;
  nodeVersion: string;
  platform: string;
  sourceBefore: SourceFingerprint;
  sourceAfter?: SourceFingerprint;
  quality?: QualityReceipt;
  suites: SuiteReceipt[];
  failures: string[];
}

/** 只枚举受控代码/规则输入；不读取 .env、日志、构建产物和历史报告。 */
export async function fingerprintSource(root: string): Promise<SourceFingerprint> {
  const files: SourceFingerprint["files"] = [];
  async function visit(relative: string, optional = false) {
    const target = path.join(root, relative);
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (
        optional &&
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      )
        return;
      throw new Error("Release input cannot be read", { cause: error });
    }
    if (info.isSymbolicLink()) throw new Error("Release input symlinks are not supported");
    if (info.isDirectory()) {
      for (const name of (await readdir(target)).sort()) await visit(path.join(relative, name));
    } else if (info.isFile()) {
      files.push({
        path: relative.split(path.sep).join("/"),
        sha256: createHash("sha256")
          .update(await readFile(target))
          .digest("hex"),
      });
    }
  }
  for (const directory of ["src", "scripts", "tests"]) await visit(directory);
  for (const item of [
    "docs",
    "web",
    "skills",
    "data",
    ".github",
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "tsconfig.build.json",
    "eslint.config.mjs",
    "AGENTS.md",
    "ARCHITECTURE.md",
    ".env.example",
    ".gitignore",
    ".prettierignore",
  ])
    await visit(item, true);
  files.sort((a, b) => a.path.localeCompare(b.path, "en"));
  return { hash: createHash("sha256").update(JSON.stringify(files)).digest("hex"), files };
}

/** 全量案例集合、数据集版本、实际不变量证据均检查，不能只相信 report.passed。 */
export function assessSuite(
  spec: (typeof RELEASE_SUITES)[number],
  report: EvalReport,
): SuiteReceipt {
  const expected = new Set(spec.dataset.cases.map((row) => row.id));
  const actual = report.results.map((row) => row.caseId);
  const failures: string[] = [];
  if (report.suite !== spec.suite || report.mode !== "offline")
    failures.push("SUITE_IDENTITY_MISMATCH");
  if (report.datasetHash !== datasetHash(spec.dataset)) failures.push("DATASET_HASH_MISMATCH");
  if (
    actual.length !== expected.size ||
    new Set(actual).size !== actual.length ||
    actual.some((id) => !expected.has(id))
  )
    failures.push("INCOMPLETE_CASE_SET");
  if (report.skippedCaseIds.length) failures.push("SKIPPED_CASES");
  for (const row of report.results) {
    if (
      row.mode !== "offline" ||
      row.strategy !== "all-tools" ||
      !row.passed ||
      row.failures.length ||
      !row.checks?.length ||
      row.checks.some((c) => !c.passed || c.actual !== c.expected)
    )
      failures.push(`CASE_FAILED:${row.caseId}`);
  }
  return {
    id: spec.id,
    suite: spec.suite,
    expectedCases: expected.size,
    observedCases: actual.length,
    passedCases: report.results.filter(
      (row) =>
        row.passed &&
        !row.failures.length &&
        row.checks?.length &&
        row.checks.every((c) => c.passed && c.actual === c.expected),
    ).length,
    failures,
    passed: failures.length === 0,
  };
}

export function releaseFailures(report: ReleaseReport): string[] {
  const failures = [...report.failures];
  if (
    !report.quality ||
    report.quality.command !== "pnpm check" ||
    report.quality.exitCode !== 0 ||
    report.quality.failure
  )
    failures.push("QUALITY_CHECK_FAILED");
  if (!report.sourceAfter || report.sourceBefore.hash !== report.sourceAfter.hash)
    failures.push("SOURCE_CHANGED_OR_UNCONFIRMED");
  if (
    report.suites.length !== RELEASE_SUITES.length ||
    new Set(report.suites.map((r) => r.suite)).size !== RELEASE_SUITES.length ||
    RELEASE_SUITES.some(
      (spec) => !report.suites.some((r) => r.id === spec.id && r.suite === spec.suite),
    )
  )
    failures.push("REQUIRED_SUITE_MISSING");
  for (const receipt of report.suites)
    if (
      !receipt.passed ||
      receipt.failures.length ||
      receipt.observedCases !== receipt.expectedCases ||
      receipt.passedCases !== receipt.expectedCases
    )
      failures.push(`SUITE_FAILED:${receipt.id}`);
  for (const spec of RELEASE_SUITES) {
    const receipt = report.suites.find((r) => r.id === spec.id && r.suite === spec.suite);
    if (receipt && receipt.expectedCases !== spec.dataset.cases.length)
      failures.push(`CASE_COUNT_CHANGED:${spec.id}`);
  }
  return [...new Set(failures)];
}

export function releaseMarkdown(report: ReleaseReport): string {
  return [
    "# SilverLife H5.5 Release Gate",
    "",
    `- Gate: **${report.status}**`,
    `- Scope: ${report.scope}; live services and production readiness are not assessed.`,
    `- Generated (UTC): ${report.generatedAt}`,
    `- Node: ${report.nodeVersion}; Platform: ${report.platform}`,
    `- Input SHA-256 before: ${report.sourceBefore.hash}`,
    `- Input SHA-256 after: ${report.sourceAfter?.hash ?? "unconfirmed"}`,
    `- Quality: pnpm check; exit ${report.quality?.exitCode ?? "not run"}`,
    "",
    "| Stage | Expected | Observed | Passed | Gate | Failures |",
    "| --- | ---: | ---: | ---: | --- | --- |",
    ...report.suites.map(
      (r) =>
        `| ${r.id} | ${r.expectedCases} | ${r.observedCases} | ${r.passedCases} | ${r.passed ? "PASS" : "FAIL"} | ${r.failures.join(", ")} |`,
    ),
    "",
    `Failures: ${report.failures.join(", ") || "none"}.`,
    "",
    "Each stage has fresh JSON/Markdown invariant evidence in this run's directory; quality.log contains the engineering check output. All required cases must pass with no skips or missing evidence, and release inputs must remain unchanged. RUNNING is not approval. Historical reports are not used as evidence.",
    "",
    "The existing recipe TODO remains an explicit placeholder in the general test suite. This offline engineering gate does not certify live model quality, third-party service availability, persistent idempotency, distributed recovery, or production deployment.",
    "",
  ].join("\n");
}

/** 实际命令使用当前 pnpm 的 Node 入口；不经过 cmd 拼接命令。 */
export async function runQualityCheck(
  root: string,
  logFile: string,
  timeoutMs = 420_000,
): Promise<QualityReceipt> {
  const cli = process.env.npm_execpath;
  const start = performance.now();
  if (!cli) {
    await writeFile(logFile, "Run this command with pnpm release:check.\n", "utf8");
    return { command: "pnpm check", exitCode: 1, durationMs: 0, failure: "PNPM_ENTRY_MISSING" };
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let ended = false;
    const child = spawn(process.execPath, [cli, "check"], {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk: Buffer) => {
      if (size + chunk.length > 8_388_608) {
        overflow = true;
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const finish = async (exitCode: number, failure?: string) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      try {
        await writeFile(logFile, redactSecrets(Buffer.concat(chunks).toString("utf8")), "utf8");
      } catch {
        failure = "QUALITY_LOG_WRITE_FAILED";
      }
      resolve({
        command: "pnpm check",
        exitCode,
        durationMs: performance.now() - start,
        ...(failure || overflow ? { failure: failure ?? "QUALITY_LOG_LIMIT" } : {}),
      });
    };
    const timer = setTimeout(() => {
      child.kill();
      void finish(124, "QUALITY_CHECK_TIMEOUT");
    }, timeoutMs);
    child.on("error", () => {
      void finish(1, "QUALITY_CHECK_START_FAILED");
    });
    child.on("close", (code) => {
      void finish(code ?? 1);
    });
  });
}

export async function runReleaseGate(options: {
  root: string;
  output: string;
  qualityCheck?: (root: string, logFile: string) => Promise<QualityReceipt>;
  runSuite?: (spec: (typeof RELEASE_SUITES)[number]) => Promise<EvalReport>;
  onStage?: (id: string, state: "running" | "PASS" | "FAIL") => void;
}): Promise<{ report: ReleaseReport; directory: string }> {
  const directory = path.join(
    options.output,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`,
  );
  await mkdir(directory, { recursive: true });
  const report: ReleaseReport = {
    version: 1,
    scope: "offline-engineering",
    status: "RUNNING",
    startedAt: new Date().toISOString(),
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    sourceBefore: await fingerprintSource(options.root),
    suites: [],
    failures: [],
  };
  // JSON 是最终判定；先生成可读报告，避免 Markdown 写失败后留下新的 PASS JSON。
  const save = async () => {
    report.generatedAt = new Date().toISOString();
    await writeFile(path.join(directory, "release.md"), releaseMarkdown(report), "utf8");
    await writeFile(
      path.join(directory, "release.json"),
      JSON.stringify(report, null, 2) + "\n",
      "utf8",
    );
  };
  await save();
  const stage = (id: string, state: "running" | "PASS" | "FAIL") => {
    try {
      options.onStage?.(id, state);
    } catch {
      /* 观察回调不能跳过门禁。 */
    }
  };
  stage("quality", "running");
  try {
    report.quality = await (options.qualityCheck ?? runQualityCheck)(
      options.root,
      path.join(directory, "quality.log"),
    );
  } catch {
    report.quality = {
      command: "pnpm check",
      exitCode: 1,
      durationMs: 0,
      failure: "QUALITY_CHECK_EXCEPTION",
    };
  }
  stage("quality", report.quality.exitCode === 0 && !report.quality.failure ? "PASS" : "FAIL");
  for (const spec of RELEASE_SUITES) {
    stage(spec.id, "running");
    let receipt: SuiteReceipt;
    try {
      const evaluation = await (options.runSuite ? options.runSuite(spec) : spec.run());
      receipt = assessSuite(spec, evaluation);
      const artifact = await writeEvalReport(evaluation, path.join(directory, spec.id));
      receipt.artifact = {
        json: path.relative(directory, artifact.json).split(path.sep).join("/"),
        markdown: path.relative(directory, artifact.markdown).split(path.sep).join("/"),
      };
    } catch {
      receipt = {
        id: spec.id,
        suite: spec.suite,
        expectedCases: spec.dataset.cases.length,
        observedCases: 0,
        passedCases: 0,
        failures: ["SUITE_EXECUTION_OR_REPORT_FAILED"],
        passed: false,
      };
    }
    report.suites.push(receipt);
    stage(spec.id, receipt.passed ? "PASS" : "FAIL");
    await save();
  }
  try {
    report.sourceAfter = await fingerprintSource(options.root);
  } catch {
    report.failures.push("FINAL_SOURCE_FINGERPRINT_FAILED");
  }
  report.failures = releaseFailures(report);
  report.status = report.failures.length ? "FAIL" : "PASS";
  await save();
  return { report, directory };
}
