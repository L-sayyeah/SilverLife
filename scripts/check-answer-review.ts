import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { runAnswerEvaluation } from "../src/eval/answer-quality/runner.ts";
import { hashEvidence } from "../src/eval/answer-quality/dataset.ts";
import { applyHumanReviews, writeAnswerReport } from "../src/eval/answer-quality/report.ts";

let executable = process.env.WEB_BROWSER_PATH;
for (const candidate of executable
  ? []
  : process.platform === "win32"
    ? [
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
      ]
    : ["/usr/bin/chromium", "/usr/bin/google-chrome"]) {
  try {
    await access(candidate);
    executable = candidate;
    break;
  } catch {
    /* try next */
  }
}
if (!executable) throw new Error("WEB_BROWSER_PATH_REQUIRED");
const report = await runAnswerEvaluation({ caseIds: ["F01", "T01"], sampleSize: 2 });
// Explicit automated UI fixture, never recorded as real human quality evidence.
const text = '</script><img src="https://example.invalid/leak" onerror="alert(1)">';
report.rows[0]!.snapshot.evidence.push({
  id: "E999",
  kind: "source",
  text,
  sha256: hashEvidence(text),
  truncated: false,
});
const directory = path.resolve("evals/answer-quality/reports/browser-fixture");
const files = await writeAnswerReport(report, directory);
const saved = JSON.parse(await readFile(files.json, "utf8")) as typeof report;
const browser = await chromium.launch({
  executablePath: executable,
  headless: true,
  args: ["--disable-background-networking", "--no-first-run"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } }),
    errors: string[] = [],
    requests: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (/^https?:/u.test(r.url())) requests.push(r.url());
  });
  await page.goto(pathToFileURL(files.html).href);
  await page.getByRole("heading", { name: "SilverLife 评测人工抽查" }).waitFor();
  assert.equal(await page.locator("#rows option").count(), 2);
  assert.equal(await page.locator("img").count(), 0);
  assert.equal(
    await page
      .getByText("展开LLM评分（建议先独立判断）", { exact: true })
      .evaluate((el) => el.parentElement?.hasAttribute("open")),
    false,
  );
  await page.locator("#reviewer").fill("automated-browser-fixture-not-a-human");
  await page.locator("#verdict").selectOption("pass");
  await page
    .locator("#reason")
    .fill("Synthetic browser round-trip test only; not an actual human evaluation.");
  for (const key of ["completion", "constraints", "grounding", "consistency", "readability"])
    await page.locator(`#score-${key}`).selectOption("2");
  await page.getByRole("button", { name: "保存本条标注到当前页面" }).click();
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出全部标注 JSON" }).click();
  const download = await downloading,
    output = path.join(directory, "synthetic-reviews.json");
  await download.saveAs(output);
  const updated = applyHumanReviews(saved, JSON.parse(await readFile(output, "utf8")));
  assert.equal(updated.rows[0]!.human?.reviewer, "automated-browser-fixture-not-a-human");
  await writeAnswerReport(updated, path.join(directory, "synthetic-imported"));
  await page.screenshot({ path: path.join(directory, "review-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: path.join(directory, "review-mobile.png"), fullPage: true });
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  console.log(
    "[Answer review] PASS: desktop/mobile, safe source rendering, no network, export/import. Annotations are automated fixtures, not human scores.",
  );
} finally {
  await browser.close();
}
