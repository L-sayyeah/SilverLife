import { parseArgs } from "node:util";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { loadProjectEnv } from "../src/config/env.ts";
import { runAnswerEvaluation } from "../src/eval/answer-quality/runner.ts";
import {
  answerSummary,
  answerGateFailures,
  applyHumanReviews,
  writeAnswerReport,
} from "../src/eval/answer-quality/report.ts";
import { hashEvidence } from "../src/eval/answer-quality/dataset.ts";
import type { AnswerMode, AnswerReport } from "../src/eval/answer-quality/types.ts";

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((a) => a !== "--"),
    options: {
      mode: { type: "string", default: "offline" },
      judge: { type: "string", default: "none" },
      case: { type: "string" },
      repeat: { type: "string", default: "1" },
      sample: { type: "string", default: "5" },
      "timeout-ms": { type: "string", default: "90000" },
      "judge-timeout-ms": { type: "string", default: "30000" },
      out: { type: "string" },
      strict: { type: "boolean", default: false },
      "require-human": { type: "boolean", default: false },
      report: { type: "string" },
      reviews: { type: "string" },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    console.log(
      'pnpm eval:answers [--mode offline|model|live] [--judge none|llm] [--case "F01,T01"] [--repeat 1..5] [--sample 5] [--strict] [--require-human] [--out DIR]\npnpm eval:answers --report <report.json> --reviews <reviews.json> [--out DIR]',
    );
    return;
  }
  if (
    !["offline", "model", "live"].includes(values.mode!) ||
    !["none", "llm"].includes(values.judge!)
  )
    throw new Error("ANSWER_EVAL_OPTIONS_INVALID");
  let report: AnswerReport;
  if (values.report || values.reviews) {
    if (!values.report || !values.reviews) throw new Error("HUMAN_REVIEW_FILES_REQUIRED");
    const raw = await readFile(path.resolve(values.report), "utf8");
    if (raw.length > 10_000_000) throw new Error("ANSWER_REPORT_TOO_LARGE");
    report = JSON.parse(raw) as AnswerReport;
    if (
      report.version !== 1 ||
      !Array.isArray(report.rows) ||
      !report.rows.length ||
      report.rows.some((r) => r.evidenceHash !== hashEvidence(r.snapshot))
    )
      throw new Error("ANSWER_REPORT_INVALID");
    const reviews = await readFile(path.resolve(values.reviews), "utf8");
    if (reviews.length > 2_000_000) throw new Error("HUMAN_REVIEW_TOO_LARGE");
    report = applyHumanReviews(report, JSON.parse(reviews));
  } else {
    if (values.mode !== "offline" || values.judge === "llm") loadProjectEnv();
    console.log(
      `[Answer eval] ${values.mode}; judge=${values.judge}; read-only tools, temporary sessions, no user database.`,
    );
    report = await runAnswerEvaluation({
      mode: values.mode as AnswerMode,
      judge: values.judge === "llm",
      caseIds: values.case?.split(/[,\s]+/u).filter(Boolean),
      repetitions: Number(values.repeat),
      sampleSize: Number(values.sample),
      timeoutMs: Number(values["timeout-ms"]),
      judgeTimeoutMs: Number(values["judge-timeout-ms"]),
      onProgress: (s) => console.log(`[Answer eval] ${s}`),
    });
  }
  const directory = path.resolve(
    values.out ??
      path.join(
        "evals/answer-quality/reports",
        values.report ? `${report.runId}-reviewed-${Date.now()}` : report.runId,
      ),
  );
  if (values.report && directory === path.dirname(path.resolve(values.report)))
    throw new Error("HUMAN_REVIEW_OUTPUT_CONFLICT");
  const files = await writeAnswerReport(report, directory),
    summary = answerSummary(report);
  console.log(
    `[Answer eval] ${JSON.stringify(summary)}\n[Answer eval] Report: ${files.markdown}\n[Answer eval] Human review: ${files.html}`,
  );
  if (
    answerGateFailures(report, { strict: values.strict, requireHuman: values["require-human"] })
      .length
  )
    process.exitCode = 1;
}
await main().catch(() => {
  console.error(
    "[Answer eval] Could not finish. Check arguments, model configuration and report/review files; raw errors and credentials are not logged.",
  );
  process.exitCode = 1;
});
