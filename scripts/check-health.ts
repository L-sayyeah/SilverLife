import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication } from "../src/app/chat-application.ts";
import { createChatServer } from "../src/app/chat-server.ts";
import { healthProvider } from "../tests/helpers/health-provider.ts";

loadProjectEnv();
const config = readTestDatabaseOptions(),
  owner = `b4_browser_${randomUUID()}`,
  root = path.dirname(PROJECT_ENV_PATH);
let browser: Browser | undefined,
  web: ReturnType<typeof createChatServer> | undefined,
  stage = "setup",
  modelCalls = 0;
const memory = await preparePersistentMemory(config, owner);
try {
  const app = new ChatApplication({
    memory: async () => memory,
    factory: prepareRuntimeFactory({
      provider: {
        generate: (...args) => {
          modelCalls++;
          return healthProvider.generate(...args);
        },
      },
      offline: true,
      demoReminders: false,
    }),
    clock: () => new Date("2026-10-24T06:00:00.000Z"),
  });
  web = createChatServer({ app, publicDir: path.join(root, "web"), demo: true });
  const url = await web.listen(0);
  let executable = process.env.WEB_BROWSER_PATH?.trim();
  if (!executable)
    for (const p of process.platform === "win32"
      ? [
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
        ]
      : ["/usr/bin/chromium", "/usr/bin/google-chrome"])
      try {
        await access(p);
        executable = p;
        break;
      } catch {
        /* next */
      }
  if (!executable) throw new Error("WEB_BROWSER_PATH_REQUIRED");
  browser = await chromium.launch({
    headless: true,
    executablePath: executable,
    args: ["--disable-background-networking", "--no-first-run"],
  });
  const page = await browser.newPage({
      viewport: { width: 1280, height: 980 },
      reducedMotion: "reduce",
    }),
    errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url + web.accessPath);
  await page.waitForFunction(
    () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
  );
  const send = async (text: string) => {
    await page.locator("#message-input").fill(text);
    await page.locator("#send-button").click();
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
  };
  stage = "inline deferred health write and editing";
  await send("记录血压130/80 mmHg，2026-10-23");
  let action = page.locator('.agenda-card[data-status="pending"]').last();
  await action.waitFor();
  assert.equal(await action.evaluate((e) => Boolean(e.closest(".message"))), true);
  assert.equal(
    (await memory.health.list({ metric: "blood_pressure", from: "2026-10-01", to: "2026-10-24" }))
      .items.length,
    0,
  );
  await action.getByRole("button", { name: "编辑", exact: true }).click();
  await action.locator('[data-field="reading"]').fill("128/78");
  await action.getByRole("button", { name: "保存修改并重新核对", exact: true }).click();
  action = page.locator('.agenda-card[data-status="pending"]').last();
  await action.getByText(/血压：128\/78 mmHg/u).waitFor();
  await action.getByRole("button", { name: "确认", exact: true }).click();
  await page.locator('.agenda-card[data-status="completed"]').waitFor();
  await send("记录血压130/80 mmHg，2026-10-22");
  action = page.locator('.agenda-card[data-status="pending"]').last();
  await action.getByRole("button", { name: "确认", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('.agenda-card[data-status="completed"]').length === 2,
  );
  stage = "actual trend, no model on expanding and mobile layout";
  await send("查看血压趋势");
  const trend = page.locator(".health-card").last();
  await trend.locator("summary").click();
  await trend.locator(".health-table tbody tr").nth(1).waitFor();
  assert.equal(await trend.locator(".health-chart").count(), 1);
  const calls = modelCalls;
  await trend.getByRole("button", { name: "刷新最新记录", exact: true }).click();
  assert.equal(modelCalls, calls);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await trend.locator(".health-table-wrap").evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    true,
    "Health table must fit on mobile without horizontal scrolling",
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  const artifacts = path.join(root, "artifacts", "b4-health");
  await mkdir(artifacts, { recursive: true });
  await trend.screenshot({ path: path.join(artifacts, "trend-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 980 });
  await trend.screenshot({ path: path.join(artifacts, "trend-desktop.png") });
  stage = "health records entry, type/date filters and read-only interaction";
  await page.getByRole("button", { name: "健康记录", exact: true }).click();
  const health = page.locator("#health-dialog");
  await health.locator(".health-record-row").nth(1).waitFor();
  assert.equal(await health.locator("#health-metric").inputValue(), "");
  await health.locator("#health-metric").selectOption("blood_glucose");
  await health.getByText(/这段时间没有已保存/u).waitFor();
  await health.locator("#health-metric").selectOption("blood_pressure");
  await health.locator(".health-record-row").nth(1).waitFor();
  await health.locator("#health-from").fill("2026-10-22");
  await health.locator("#health-to").fill("2026-10-22");
  await health.getByRole("button", { name: "查看记录", exact: true }).click();
  await health.getByText(/已加载 1 条/u).waitFor();
  assert.equal(await health.locator(".health-record-row").count(), 1);
  assert.match(await health.locator(".health-record-row").innerText(), /130\/80/u);
  await health.locator("#health-from").fill("2026-10-01");
  await health.locator("#health-to").fill("2026-10-24");
  await health.getByRole("button", { name: "查看记录", exact: true }).click();
  await health.locator(".health-record-row").nth(1).waitFor();
  await health.getByRole("button", { name: "查看趋势", exact: true }).click();
  await health.locator("#health-trend .health-chart").waitFor();
  await health.screenshot({ path: path.join(artifacts, "records-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await health.screenshot({ path: path.join(artifacts, "records-mobile.png") });
  assert.equal(
    await health.evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
    true,
    "Health dialog must fit mobile viewport",
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  await page.setViewportSize({ width: 1280, height: 980 });
  assert.equal(modelCalls, calls);
  stage = "correction and deletion use confirmation and refresh current trend";
  await health
    .locator(".health-record-row")
    .filter({ hasText: "128/78" })
    .getByRole("button", { name: "查看详情", exact: true })
    .click();
  const dialog = page.locator("#agenda-detail-dialog");
  await dialog.getByRole("button", { name: "修改", exact: true }).click();
  await dialog.locator('[data-field="reading"]').fill("126/76");
  await dialog.getByRole("button", { name: "保存修改并重新核对", exact: true }).click();
  action = page.locator('.agenda-card[data-status="pending"]').last();
  await action.waitFor();
  assert.equal(
    await health.isVisible(),
    false,
    "Health manager closes to show the inline confirmation",
  );
  await action.getByRole("button", { name: "确认", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('.agenda-card[data-status="pending"]').length === 0,
  );
  await trend.getByRole("button", { name: "刷新最新记录", exact: true }).click();
  await trend.locator("tbody").getByText("126/76 mmHg", { exact: true }).waitFor();
  assert.equal(modelCalls, calls);
  await page.getByRole("button", { name: "健康记录", exact: true }).click();
  await health.locator(".health-record-row").filter({ hasText: "126/76" }).waitFor();
  await health
    .locator(".health-record-row")
    .filter({ hasText: "126/76" })
    .getByRole("button", { name: "查看详情", exact: true })
    .click();
  await dialog.getByRole("button", { name: "删除", exact: true }).click();
  action = page.locator('.agenda-card[data-status="pending"]').last();
  await action.waitFor();
  await action.getByRole("button", { name: "确认", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('.agenda-card[data-status="pending"]').length === 0,
  );
  await trend.getByRole("button", { name: "刷新最新记录", exact: true }).click();
  await trend.getByText(/共 1 条已确认记录/u).waitFor();
  assert.equal(await trend.locator(".health-chart").count(), 0);
  assert.equal(modelCalls, calls);
  stage = "curated source cards and reload persistence";
  await send("查看科普");
  const knowledge = page.locator(".health-card").last();
  await knowledge.locator("summary").click();
  await knowledge.locator('a[href^="https://www.nhs.uk/"]').waitFor();
  await page.reload();
  await page.waitForFunction(
    () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
  );
  const restored = page.locator(".health-card").filter({ hasText: "血压记录与趋势" }).last();
  await restored.locator("summary").click();
  await restored.getByText(/共 1 条已确认记录/u).waitFor();
  const afterReload = modelCalls;
  await page.getByRole("button", { name: "健康记录", exact: true }).click();
  await health.locator(".health-record-row").waitFor();
  assert.equal(await health.locator(".health-record-row").count(), 1);
  assert.equal(modelCalls, afterReload);
  await health.getByRole("button", { name: "通过对话添加", exact: true }).click();
  assert.equal(await health.isVisible(), false);
  assert.match(await page.locator("#message-input").inputValue(), /帮我记录今天血压/u);
  assert.equal(modelCalls, afterReload);
  assert.deepEqual(errors, []);
  console.log(
    "[B4 browser] PASS: health records entry, type/date filters, inline confirmation, editing, trend, mobile layout, deletion, citations and persistence; clicks use no model calls.",
  );
} catch (error) {
  console.error(`[B4 browser] FAILED at: ${stage}`);
  console.error(error instanceof Error ? error.message : "Synthetic browser failure");
  process.exitCode = 1;
} finally {
  await browser?.close();
  await web?.close();
  await memory.close();
  const db = new PgMemoryDatabase(config);
  try {
    await db.query("DELETE FROM users WHERE id=$1", [owner]);
  } finally {
    await db.close();
  }
}
