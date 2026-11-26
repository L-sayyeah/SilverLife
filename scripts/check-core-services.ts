import assert from "node:assert/strict";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { createChatServer } from "../src/app/chat-server.ts";
import { ReminderWorker } from "../src/domains/reminders/worker.ts";
import { coreHarness } from "../tests/helpers/core-harness.ts";
loadProjectEnv();
const h = await coreHarness(readTestDatabaseOptions()),
  root = path.dirname(PROJECT_ENV_PATH);
let browser: Browser | undefined,
  web: ReturnType<typeof createChatServer> | undefined,
  stage = "setup";
try {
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
  web = createChatServer({ app: h.app, publicDir: path.join(root, "web"), demo: true });
  const page = await browser.newPage({
      viewport: { width: 1280, height: 980 },
      reducedMotion: "reduce",
    }),
    errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const coreUrl = await web.listen(0);
  await page.goto(coreUrl + web.accessPath);
  const idle = () =>
    page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
  await idle();
  const send = async (input: string) => {
    await page.locator("#message-input").fill(input);
    await page.locator("#send-button").click();
    await idle();
  };
  const pending = () => page.locator('.agenda-card[data-status="pending"]').last();
  const confirm = async () => {
    const a = pending();
    await a.waitFor();
    await a.getByRole("button", { name: "确认", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelectorAll('.agenda-card[data-status="pending"]').length === 0,
    );
  };
  stage = "short chat and inline preference confirmation";
  await send("晚上好，陪我聊聊天");
  assert.equal(h.modelCalls, 1);
  assert.equal(h.remote.calls.length, 0);
  await send("请记住：不吃香菜");
  let action = pending();
  await action.waitFor();
  assert.equal(await action.evaluate((e) => Boolean(e.closest(".message"))), true);
  assert.equal((await h.app.profiles()).items.length, 0);
  let calls = h.modelCalls;
  await action.getByRole("button", { name: "编辑", exact: true }).click();
  await action.locator('[data-field="text"]').fill("不吃香菜和芹菜");
  await action.getByRole("button", { name: "保存修改并重新核对", exact: true }).click();
  await pending()
    .getByText(/不吃香菜和芹菜/u)
    .waitFor();
  await confirm();
  assert.equal(h.modelCalls, calls);
  await page.getByRole("button", { name: "查看已保存内容", exact: true }).last().click();
  const detail = page.locator("#agenda-detail-dialog");
  await detail.getByRole("button", { name: "修改", exact: true }).click();
  await detail.locator('[data-field="text"]').fill("不吃芹菜");
  await detail.getByRole("button", { name: "保存修改并重新核对", exact: true }).click();
  await confirm();
  assert.equal((await h.app.profiles()).items[0]!.text, "不吃芹菜");
  assert.equal(h.modelCalls, calls);
  stage = "natural recall without checkbox and source expansion";
  await send("合成旧话题：周日想去公园");
  await page.locator("#new-chat").click();
  await page.locator("#new-title").fill("B5综合任务");
  await page.locator("#create-session-button").click();
  await page.locator("#new-dialog").waitFor({ state: "hidden" });
  await page.waitForFunction(
    () => document.querySelector("#session-title")?.textContent === "B5综合任务",
  );
  await idle();
  assert.equal(await page.locator("#recall-history").isChecked(), false);
  await send("我们上次聊了什么？");
  const source = page.locator(".history-card").last();
  calls = h.modelCalls;
  await source.locator("summary").click();
  await source.getByText(/合成旧话题：周日想去公园/u).waitFor();
  assert.equal(h.modelCalls, calls);
  await source.locator("summary").click();
  stage = "preference-aware menu, details, replacement and confirmed note";
  await send("给2人一周菜单，按已经确认的偏好安排");
  let menu = page.locator(".business-card").filter({ hasText: "一周菜单与购物清单" }).last();
  await menu.waitFor();
  assert.equal(
    h.remote.calls.some(
      (c) =>
        c.name === "mcp_howtocook_recommendMeals" &&
        Array.isArray(c.args.avoidItems) &&
        c.args.avoidItems.includes("芹菜"),
    ),
    true,
  );
  calls = h.modelCalls;
  const remoteCalls = h.remote.calls.length;
  await menu.locator("summary").first().click();
  await menu.getByText("购物清单", { exact: true }).waitFor();
  assert.equal(h.modelCalls, calls);
  assert.equal(h.remote.calls.length, remoteCalls);
  await send("菜单换菜：周一晚餐换成西红柿炒鸡蛋");
  menu = page.locator(".business-card").filter({ hasText: "一周菜单与购物清单" }).last();
  await menu.getByRole("button", { name: "申请保存备忘录", exact: true }).click();
  await confirm();
  calls = h.modelCalls;
  await page.locator("#open-notes").click();
  await page
    .locator("#notes-list")
    .getByText(/一周菜单/u)
    .waitFor();
  await page.locator('[data-close-dialog="notes-dialog"]').click();
  assert.equal(h.modelCalls, calls);
  stage = "trip calendar and reminder in a single component confirmation";
  await send("安排出游，明天上午9点从起点步行到终点，北京");
  const route = page.locator(".business-card").filter({ hasText: "来源：高德" }).last();
  await route.getByRole("button", { name: "关联日历", exact: true }).click();
  const schedule = page.getByRole("dialog").filter({ hasText: "关联日历" });
  await schedule.getByLabel("提前多少分钟提醒（可选）").fill("30");
  await schedule.getByRole("button", { name: "生成确认卡", exact: true }).click();
  action = pending();
  await action.waitFor();
  await action.getByText(/提前 30 分钟/u).waitFor();
  const artifacts = path.join(root, "artifacts", "b5-core");
  await mkdir(artifacts, { recursive: true });
  await action.screenshot({ path: path.join(artifacts, "confirmation-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  await action.screenshot({ path: path.join(artifacts, "confirmation-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 980 });
  calls = h.modelCalls;
  await confirm();
  await page.locator("#open-calendar").click();
  await page.locator('[data-date="2026-10-25"]').click();
  await page.locator("#calendar-events").getByText(/起点/u).waitFor();
  await page.locator('[data-close-dialog="calendar-dialog"]').click();
  assert.equal(h.modelCalls, calls);
  h.advance("2026-10-25T00:30:01.000Z");
  const worker = new ReminderWorker(h.memory.db, { owner: h.owner, clock: h.clock });
  try {
    await worker.tick();
  } finally {
    await worker.stop();
  }
  await page.locator("#open-reminders").click();
  await page.locator("#reminder-list").getByText(/起点/u).waitFor();
  await page.locator('[data-close-dialog="reminders-dialog"]').click();
  assert.equal(h.modelCalls, calls);
  stage = "health component, keyboard close and forgetting preference";
  await page.locator("#open-health").focus();
  await page.keyboard.press("Enter");
  await page.locator("#health-dialog").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#health-dialog").isVisible(), false);
  assert.equal(h.modelCalls, calls);
  await send("忘记偏好：不吃芹菜");
  await confirm();
  assert.equal((await h.app.profiles()).items.length, 0);
  await page.reload();
  await idle();
  await send("普通聊天，今天心情不错");
  assert.deepEqual(errors, []);
  console.log(
    "[B5 browser] PASS: inline preference cards, natural history sources, menus and replacement, notes, route/calendar/reminder, keyboard/mobile and continued chat. Component actions add no model calls.",
  );
} catch (error) {
  console.error(`[B5 browser] FAILED at: ${stage}`);
  console.error(error instanceof Error ? error.message : "Synthetic browser failure");
  process.exitCode = 1;
} finally {
  await browser?.close();
  await web?.close();
  await h.close();
}
