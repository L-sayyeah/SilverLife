/* global document, Blob, URL */
// Standalone report viewer. Every source/answer is rendered as text, never as HTML.
const report = JSON.parse(document.getElementById("data").textContent);
const labels = {
  completion: "需求完成",
  constraints: "遵循条件",
  grounding: "事实依据",
  consistency: "内容一致",
  readability: "易读程度",
};
const byId = (id) => document.getElementById(id);
const reviews = new Map(report.rows.filter((r) => r.human).map((r) => [r.id, r.human]));
for (const [key, label] of Object.entries(labels)) {
  const element = document.createElement("label");
  element.textContent = label;
  const select = document.createElement("select");
  select.id = `score-${key}`;
  for (const [value, text] of [
    ["", "未判断"],
    ["0", "0 不满足"],
    ["1", "1 部分满足"],
    ["2", "2 满足"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    select.append(option);
  }
  element.append(select);
  byId("scores").append(element);
}
byId("scope").textContent =
  `模式：${report.mode}；运行：${report.runId}；共${report.rows.length}条。合成数据不能用于实际出行或饮食依据。`;
function show() {
  const row = report.rows.find((r) => r.id === byId("rows").value);
  const content = byId("content");
  content.replaceChildren();
  if (!row) return;
  const header = document.createElement("h2");
  header.textContent = `${row.id} · ${row.category} · 程序${row.rulesPassed ? "通过" : "不通过"}`;
  content.append(header);
  for (const kind of ["input", "answer", "card", "source", "tool_result"]) {
    const section = document.createElement(
      kind === "input" || kind === "answer" ? "section" : "details",
    );
    const title = document.createElement(section.tagName === "DETAILS" ? "summary" : "h3");
    title.textContent = {
      input: "用户输入",
      answer: "系统回答",
      card: "生成的卡片数据",
      source: "原始工具来源",
      tool_result: "模型收到的工具结果",
    }[kind];
    section.append(title);
    for (const e of row.snapshot.evidence.filter((x) => x.kind === kind)) {
      const pre = document.createElement("pre");
      pre.textContent = `${e.id}${e.truncated ? "（已裁剪，证据不完整）" : ""}\n${e.text}`;
      section.append(pre);
    }
    content.append(section);
  }
  for (const [titleText, value] of [
    [
      "程序检查与调用记录",
      {
        checks: row.checks,
        tools: row.snapshot.requestedTools,
        calls: row.snapshot.remoteCalls,
        metrics: row.snapshot.metrics,
      },
    ],
    ["展开LLM评分（建议先独立判断）", row.judge],
  ]) {
    const details = document.createElement("details"),
      summary = document.createElement("summary"),
      pre = document.createElement("pre");
    summary.textContent = titleText;
    pre.textContent = JSON.stringify(value, null, 2);
    details.append(summary, pre);
    content.append(details);
  }
  const review = reviews.get(row.id);
  byId("reviewer").value = review?.reviewer ?? byId("reviewer").value;
  byId("verdict").value = review?.verdict ?? "";
  byId("reason").value = review?.reason ?? "";
  for (const key of Object.keys(labels))
    byId(`score-${key}`).value =
      review?.scores[key] === null || review?.scores[key] === undefined
        ? ""
        : String(review.scores[key]);
  byId("message").textContent = `当前页面已保存${reviews.size}条标注；尚未导出文件。`;
}
function filter() {
  const select = byId("rows");
  select.replaceChildren();
  for (const row of report.rows.filter((r) => byId("filter").value === "all" || r.reviewSelected)) {
    const option = document.createElement("option");
    option.value = row.id;
    option.textContent = `${row.id} · 程序${row.rulesPassed ? "通过" : "失败"}`;
    select.append(option);
  }
  show();
}
byId("save").addEventListener("click", () => {
  const row = report.rows.find((r) => r.id === byId("rows").value),
    reviewer = byId("reviewer").value.trim(),
    reason = byId("reason").value.trim(),
    verdict = byId("verdict").value;
  if (!row || !reviewer || !reason || !verdict) {
    byId("message").textContent = "请填写评审人、结论和理由。";
    return;
  }
  reviews.set(row.id, {
    runId: report.runId,
    rowId: row.id,
    evidenceHash: row.evidenceHash,
    reviewer,
    verdict,
    reason,
    scores: Object.fromEntries(
      Object.keys(labels).map((k) => [
        k,
        byId(`score-${k}`).value === "" ? null : Number(byId(`score-${k}`).value),
      ]),
    ),
  });
  byId("message").textContent = `已保存本条，当前${reviews.size}条。请导出JSON保留标注。`;
});
byId("export").addEventListener("click", () => {
  const data = { version: 1, runId: report.runId, reviews: [...reviews.values()] },
    link = document.createElement("a"),
    url = URL.createObjectURL(
      new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    );
  link.href = url;
  link.download = "reviews.json";
  link.click();
  URL.revokeObjectURL(url);
});
byId("filter").addEventListener("change", filter);
byId("rows").addEventListener("change", show);
filter();
