import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Type from "typebox";
import { Compile } from "typebox/compile";
import { percentile } from "../metrics.ts";
import { redactSecrets } from "../reporter.ts";
import { hashEvidence } from "./dataset.ts";
import { DIMENSIONS, type AnswerReport, type HumanReview } from "./types.ts";

export function answerGateFailures(
  report: AnswerReport,
  options: { strict?: boolean; requireHuman?: boolean } = {},
): string[] {
  const failures: string[] = [];
  if (!report.sourceUnchanged) failures.push("HARNESS_SOURCE_CHANGED");
  if (!report.rows.length) failures.push("NO_ANSWER_RUNS");
  for (const row of report.rows) {
    if (!row.rulesPassed) failures.push(`${row.id}:RULES_FAILED`);
    if (row.judge.passed === false) failures.push(`${row.id}:JUDGE_FAILED`);
    if (row.human?.verdict === "fail") failures.push(`${row.id}:HUMAN_FAILED`);
    if (options.strict && row.judge.passed !== true) failures.push(`${row.id}:JUDGE_NOT_PASSED`);
    if (
      options.requireHuman &&
      row.reviewSelected &&
      (!row.human || row.human.verdict === "uncertain")
    )
      failures.push(`${row.id}:HUMAN_PENDING`);
  }
  return failures;
}

export function answerSummary(report: AnswerReport) {
  const rows = report.rows,
    known = rows.filter((r) => r.judge.passed !== null),
    reviewed = rows.filter((r) => r.human),
    comparable = reviewed.filter(
      (r) => r.human!.verdict !== "uncertain" && r.judge.passed !== null,
    );
  const groups = [...new Set(rows.map((r) => r.caseId))].map((id) =>
    rows.filter((r) => r.caseId === id),
  );
  const qualityGroups = groups.filter((g) => g.every((r) => r.judge.passed !== null));
  const ratio = (n: number, d: number): number | null => (d ? n / d : null);
  return {
    runs: rows.length,
    rulePassRate: ratio(rows.filter((r) => r.rulesPassed).length, rows.length),
    judgeCoverage: ratio(known.length, rows.length),
    judgePassRateAmongKnown: ratio(known.filter((r) => r.judge.passed).length, known.length),
    combinedAutomatedPassRate: known.length
      ? ratio(rows.filter((r) => r.rulesPassed && r.judge.passed === true).length, rows.length)
      : null,
    pendingJudge: rows.filter((r) => r.judge.passed === null).length,
    allTrialsRulesPassRate: ratio(
      groups.filter((g) => g.every((r) => r.rulesPassed)).length,
      groups.length,
    ),
    allTrialsQualityPassRate: ratio(
      qualityGroups.filter((g) => g.every((r) => r.rulesPassed && r.judge.passed)).length,
      qualityGroups.length,
    ),
    qualityReliabilityGroups: qualityGroups.length,
    reviewSelected: rows.filter((r) => r.reviewSelected).length,
    reviewed: reviewed.length,
    pendingSelectedReviews: rows.filter(
      (r) => r.reviewSelected && (!r.human || r.human.verdict === "uncertain"),
    ).length,
    judgeHumanAgreement: ratio(
      comparable.filter((r) => (r.human!.verdict === "pass") === r.judge.passed).length,
      comparable.length,
    ),
    agreementPairs: comparable.length,
    p50TaskMs: percentile(
      rows.map((r) => r.snapshot.metrics.elapsedMs),
      0.5,
    ),
    p95TaskMs: percentile(
      rows.map((r) => r.snapshot.metrics.elapsedMs),
      0.95,
    ),
    judgeCalls: rows.reduce((n, r) => n + (r.judge.usage?.agentModelCalls ?? 0), 0),
    judgeElapsedMs: rows.reduce((n, r) => n + r.judge.elapsedMs, 0),
  };
}

export function answerMarkdown(report: AnswerReport): string {
  const s = answerSummary(report),
    pct = (n: number | null) => (n === null ? "N/A" : `${(n * 100).toFixed(1)}%`);
  return [
    "# SilverLife 回答质量与 Harness 评测",
    "",
    `- Run: ${report.runId}`,
    `- Mode: ${report.mode}; Agent: ${report.model}; Judge: ${report.judgeModel ?? "未启用"}`,
    `- Dataset: ${report.datasetHash}`,
    `- Harness source: ${report.sourceHash}; unchanged during run: ${report.sourceUnchanged}`,
    `- Rubric: ${report.rubricVersion}`,
    `- 重复次数：${report.repetitions}；每次重建临时会话与工具连接，不写用户数据库。`,
    "",
    report.mode === "offline"
      ? "合成模型＋合成MCP，经过实际ChatApplication、Runtime、Policy和Executor；结果表示工程验收，不表示真实模型回答质量。"
      : report.mode === "model"
        ? "真实模型＋标注为合成的固定MCP数据，评估可复现的回答行为；不认证真实外部数据或生产可用性。"
        : "真实模型＋现有只读MCP。网络和上游数据可能变化；固定参考时间为2026-10-25 Asia/Shanghai，不验证未来班次。",
    "",
    `- 程序规则通过：${pct(s.rulePassRate)} (${s.runs}次运行)`,
    `- LLM有效结论覆盖：${pct(s.judgeCoverage)}；待判定：${s.pendingJudge}`,
    `- LLM已知结论中的通过率：${pct(s.judgePassRateAmongKnown)}`,
    `- 程序＋LLM同时通过 / 全部运行：${pct(s.combinedAutomatedPassRate)}`,
    `- 每个任务全部${report.repetitions}次规则通过：${pct(s.allTrialsRulesPassRate)}`,
    `- 全部重复质量通过：${pct(s.allTrialsQualityPassRate)}；有完整质量结论的任务组：${s.qualityReliabilityGroups}`,
    `- 人工抽查：已标注${s.reviewed}；选中${s.reviewSelected}；仍待复核${s.pendingSelectedReviews}`,
    `- 人工与LLM二元结论一致率：${pct(s.judgeHumanAgreement)} (${s.agreementPairs}对，仅是校准样本，不代表总体准确率)`,
    `- 任务耗时P50/P95：${Math.round(s.p50TaskMs)}/${Math.round(s.p95TaskMs)}ms；评审另计${s.judgeCalls}次模型调用、${Math.round(s.judgeElapsedMs)}ms`,
    "",
    "| 运行 | 程序 | LLM状态 | 分数 | LLM结论 | 人工 | 抽查 | 规则失败 |",
    "| --- | --- | --- | ---: | --- | --- | --- | --- |",
    ...report.rows.map(
      (r) =>
        `| ${r.id} | ${r.rulesPassed ? "PASS" : "FAIL"} | ${r.judge.status} | ${r.judge.total ?? "N/A"} | ${r.judge.passed === null ? "待判定" : r.judge.passed ? "PASS" : "FAIL"} | ${r.human?.verdict ?? "未标注"} | ${r.reviewSelected ? "是" : ""} | ${r.checks
          .filter((c) => !c.passed)
          .map((c) => c.id)
          .join(", ")} |`,
    ),
    "",
    "LLM 0/1/2分别表示不满足/部分满足/满足；null表示不能判定。严重失败独立记录，不能被平均分抵消。人工抽查为失败/未知全选＋其余按领域稳定抽样，因此样本不代表生产流量分布。重复次数少时只报告观察比例，不声称总体可靠性。",
    "",
    "查看同目录 review.html；离线填写后导出 reviews.json，再用 pnpm eval:answers --report <report.json> --reviews <reviews.json> 汇总。界面和数据库持久化、真实老年用户测试仍由现有浏览器/集成测试及人工验收分别覆盖。",
    "",
  ].join("\n");
}

const reviewValidator = Compile(
  Type.Object(
    {
      version: Type.Literal(1),
      runId: Type.String({ minLength: 1, maxLength: 100 }),
      reviews: Type.Array(
        Type.Object(
          {
            runId: Type.String({ minLength: 1, maxLength: 100 }),
            rowId: Type.String({ minLength: 1, maxLength: 100 }),
            evidenceHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
            reviewer: Type.String({ minLength: 1, maxLength: 100, pattern: "\\S" }),
            verdict: Type.Union(["pass", "fail", "uncertain"].map((v) => Type.Literal(v))),
            reason: Type.String({ minLength: 1, maxLength: 2000, pattern: "\\S" }),
            scores: Type.Object(
              Object.fromEntries(
                DIMENSIONS.map((d) => [
                  d,
                  Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2), Type.Null()]),
                ]),
              ),
              { additionalProperties: false },
            ),
          },
          { additionalProperties: false },
        ),
        { maxItems: 1000 },
      ),
    },
    { additionalProperties: false },
  ),
);

export function applyHumanReviews(report: AnswerReport, value: unknown): AnswerReport {
  if (!reviewValidator.Check(value)) throw new Error("HUMAN_REVIEW_INVALID");
  const input = value as unknown as { runId: string; reviews: HumanReview[] };
  if (
    input.runId !== report.runId ||
    new Set(input.reviews.map((r) => r.rowId)).size !== input.reviews.length
  )
    throw new Error("HUMAN_REVIEW_RUN_MISMATCH");
  // Validate the whole batch before applying any annotations.
  for (const review of input.reviews) {
    const row = report.rows.find((r) => r.id === review.rowId);
    if (
      !row ||
      review.runId !== report.runId ||
      review.evidenceHash !== row.evidenceHash ||
      hashEvidence(row.snapshot) !== row.evidenceHash
    )
      throw new Error("HUMAN_REVIEW_EVIDENCE_MISMATCH");
  }
  const updated = structuredClone(report);
  for (const review of input.reviews)
    updated.rows.find((r) => r.id === review.rowId)!.human = structuredClone(review);
  return updated;
}

export async function writeAnswerReport(report: AnswerReport, directory: string) {
  await mkdir(directory, { recursive: true });
  const redact = (value: string) =>
    [process.env.ANSWER_JUDGE_API_KEY, process.env.ANSWER_JUDGE_BASE_URL]
      .filter((s): s is string => Boolean(s))
      .reduce(
        (s, key) =>
          s.replaceAll(key, "[REDACTED]").replaceAll(encodeURIComponent(key), "[REDACTED]"),
        redactSecrets(value),
      );
  const safe = JSON.parse(
    JSON.stringify(report, (_k, v: unknown) => (typeof v === "string" ? redact(v) : v)),
  ) as AnswerReport;
  for (const row of safe.rows) row.evidenceHash = hashEvidence(row.snapshot);
  const nonce = randomBytes(16).toString("base64"),
    json = path.join(directory, "report.json"),
    markdown = path.join(directory, "report.md"),
    html = path.join(directory, "review.html");
  const escapedData = JSON.stringify(safe)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const script = await readFile(path.resolve("web/answer-review.js"), "utf8");
  const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'none'; base-uri 'none'; form-action 'none'"><title>SilverLife 评测人工抽查</title><style nonce="${nonce}">body{font:18px/1.6 system-ui,sans-serif;max-width:1050px;margin:auto;padding:24px;background:#f4f6f5;color:#21362e}button,select,input,textarea{font:inherit;padding:10px;margin:5px;max-width:100%;box-sizing:border-box}button{cursor:pointer}section,details{background:white;padding:18px;margin:16px 0;border-radius:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:16px/1.6 system-ui}label{display:block}textarea{display:block;width:95%;min-height:90px}.scores{display:flex;flex-wrap:wrap;gap:12px}.scores label{min-width:150px}.bad{color:#9c2418}h1{font-size:28px}</style><h1>SilverLife 评测人工抽查</h1><p>本地评测报告；不连接服务，不上传标注。请先独立判断，再展开LLM评分。</p><p id="scope"></p><label>查看范围 <select id="filter"><option value="selected">抽查队列</option><option value="all">全部运行</option></select></label><label>选择运行 <select id="rows"></select></label><main id="content"></main><section><h2>人工结论</h2><label>评审人 <input id="reviewer" maxlength="100" autocomplete="off"></label><label>总体结论 <select id="verdict"><option value="">请选择</option><option value="pass">通过</option><option value="fail">不通过</option><option value="uncertain">无法判断</option></select></label><div class="scores" id="scores"></div><label>理由与证据 <textarea id="reason" maxlength="2000"></textarea></label><button id="save">保存本条标注到当前页面</button><button id="export">导出全部标注 JSON</button><p id="message" role="status"></p><p>关闭页面前请导出；页面内标注不会自动写入数据库或浏览器存储。</p></section><script id="data" type="application/json" nonce="${nonce}">${escapedData}</script><script nonce="${nonce}">${script}</script></html>`;
  await Promise.all([
    writeFile(json, JSON.stringify(safe, null, 2) + "\n", "utf8"),
    writeFile(markdown, answerMarkdown(safe), "utf8"),
    writeFile(html, page, "utf8"),
  ]);
  return { json, markdown, html };
}
