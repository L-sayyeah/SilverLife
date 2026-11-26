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
import { planningFixture } from "../tests/helpers/planning-fixture.ts";
import { planningProvider } from "../tests/helpers/planning-provider.ts";

loadProjectEnv();
const config = readTestDatabaseOptions(),
  owner = `b3_browser_${randomUUID()}`,
  root = path.dirname(PROJECT_ENV_PATH),
  fixture = planningFixture();
let modelCalls = 0;
let stage = "setup",
  browser: Browser | undefined,
  web: ReturnType<typeof createChatServer> | undefined;
const memory = await preparePersistentMemory(config, owner);
try {
  const app = new ChatApplication({
    memory: async () => memory,
    factory: prepareRuntimeFactory({
      provider: {
        generate: (...args) => {
          modelCalls++;
          return planningProvider.generate(...args);
        },
      },
      offline: true,
      mcpSetup: fixture.setup,
      demoReminders: false,
    }),
  });
  web = createChatServer({ app, publicDir: path.join(root, "web"), demo: true });
  const url = await web.listen(0);
  let executable = process.env.WEB_BROWSER_PATH?.trim();
  if (!executable)
    for (const candidate of process.platform === "win32"
      ? [
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
        ]
      : ["/usr/bin/chromium", "/usr/bin/google-chrome"])
      try {
        await access(candidate);
        executable = candidate;
        break;
      } catch {
        /* next browser */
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
  stage = "recipe detail and inline confirmation";
  await send("查看真实菜谱");
  const recipe = page.locator(".business-card").first();
  await recipe.waitFor();
  const before = fixture.calls.length;
  await recipe.locator("summary").first().click();
  await recipe.getByText("合成测试步骤", { exact: true }).waitFor();
  assert.equal(fixture.calls.length, before);
  await recipe.getByRole("button", { name: "申请保存备忘录" }).click();
  const action = page.locator('.agenda-card[data-status="pending"]').first();
  await action.waitFor();
  assert.equal(
    await action.evaluate((e) => e.closest(".message")?.querySelectorAll(".business-card").length),
    1,
  );
  await action.getByRole("button", { name: "确认", exact: true }).click();
  await page.locator('.agenda-card[data-status="completed"]').first().waitFor();
  stage = "menu and task switching";
  await send("请给2个人规划一周菜单");
  const menu = page.locator(".business-card").filter({ hasText: "一周菜单与购物清单" }).last();
  await menu.locator("summary").first().click();
  await menu.getByText("购物清单", { exact: true }).waitFor();
  await send("帮我安排去终点的行程");
  await page.locator("#task-list summary").waitFor();
  await send("先加备忘录：出门带水杯");
  assert.equal(await page.locator("#task-list summary").count(), 1);
  await page.reload();
  await page.waitForFunction(
    () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
  );
  await page.locator("#task-list summary").click();
  await page.getByRole("button", { name: "继续此任务", exact: true }).click();
  await send("起点是起点，在北京，步行");
  const route = page.locator(".business-card").filter({ hasText: "来源：高德" }).last();
  await route.waitFor();
  await route.locator("summary").click();
  await route.getByText("沿合成测试道路步行至入口", { exact: true }).waitFor();
  assert.equal(await page.locator("#task-list summary").count(), 0);
  stage = "calendar linkage and restored components";
  await route.getByRole("button", { name: "关联日历", exact: true }).click();
  await page.getByLabel("计划日期", { exact: true }).fill("2026-11-01");
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/save") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "生成确认卡", exact: true }).click();
  const receipt = await saved;
  assert.equal(receipt.ok(), true, JSON.stringify(await receipt.json()));
  await page
    .locator("dialog")
    .filter({ has: page.getByRole("heading", { name: "关联日历" }) })
    .waitFor({ state: "detached" });
  await page.reload();
  await page.locator(".business-card").first().waitFor();
  assert.ok((await page.locator(".business-card").count()) >= 3);
  stage = "name/address campus selection, automatic continuation and persisted departure";
  await send("请启动出行规划流程，安排去北京故宫的行程，起点和交通方式我稍后补充。");
  const modelsBefore = modelCalls;
  await send("我打算从西安北站到西安交通大学，坐地铁或者公交，时间是明天上午10点钟");
  assert.equal(
    modelCalls,
    modelsBefore,
    "Providing route information should resume the active workflow",
  );
  const choices = page.locator(".place-card").last();
  await choices.waitFor();
  assert.equal(await choices.evaluate((e) => !!e.closest(".message.assistant")), true);
  assert.doesNotMatch(await choices.innerText(), /复制|108\.94|34\.37/);
  await page.reload();
  await page.locator(".place-card").last().waitFor();
  const refreshedChoices = page.locator(".place-card").last();
  await refreshedChoices.getByRole("button", { name: /兴庆校区/ }).click();
  const rpcBefore = fixture.calls.length;
  await refreshedChoices.getByRole("button", { name: "按所选地点规划路线", exact: true }).click();
  const transit = page.locator(".business-card").filter({ hasText: "计划出发：" }).last();
  await transit.waitFor();
  await page.locator('.place-card[data-choice-state="closed"]').last().waitFor();
  assert.equal(
    modelCalls,
    modelsBefore,
    "Selecting a campus should query the route without a model call",
  );
  assert.equal(
    fixture.calls.slice(rpcBefore).filter((c) => c.name === "maps_text_search").length,
    0,
  );
  assert.match(await transit.innerText(), /09:00/);
  assert.match(await transit.innerText(), /兴庆校区/);
  await transit.getByRole("button", { name: "关联日历", exact: true }).click();
  assert.equal(await page.getByLabel("计划时间（可选）", { exact: true }).inputValue(), "09:00");
  await page.locator("dialog").getByRole("button", { name: "取消", exact: true }).click();
  stage = "direct Agent route choices remain active and submit without model calls";
  await send("我打算从西安北站到西安交通大学，坐地铁或者公交，时间是明天上午10点钟");
  const direct = page.locator('.place-card[data-choice-state="active"]').last();
  await direct.waitFor();
  const directModels = modelCalls;
  await send("兴庆校区");
  await direct.waitFor({ state: "detached" });
  assert.equal(modelCalls, directModels);
  stage = "compact model-defined form, reload, typed choices and one submission";
  await send("帮我规划复杂出行，几个条件都没确定");
  await page.locator('.task-form-card[data-choice-state="active"]').waitFor();
  await page.reload();
  const taskForm = page.locator('.task-form-card[data-choice-state="active"]').last();
  await taskForm.waitFor();
  assert.equal(await taskForm.locator("tr").count(), 5);
  assert.equal(await taskForm.evaluate((e) => !!e.closest(".message.assistant")), true);
  await taskForm.getByLabel("从哪里出发", { exact: true }).fill("起点");
  await taskForm.getByLabel("要去哪里", { exact: true }).fill("终点");
  await taskForm.getByLabel("交通方式", { exact: true }).selectOption("walking");
  await taskForm.getByLabel("哪一天", { exact: true }).fill("2026-11-02");
  await taskForm.getByLabel("出发时间（可选）", { exact: true }).fill("09:00");
  const formModels = modelCalls,
    routeBefore = fixture.calls.filter((c) => c.name === "maps_direction_walking").length;
  await taskForm.getByRole("button", { name: "提交并继续", exact: true }).click();
  await page.locator('.task-form-card[data-choice-state="closed"]').last().waitFor();
  assert.equal(modelCalls, formModels);
  assert.equal(
    fixture.calls.filter((c) => c.name === "maps_direction_walking").length,
    routeBefore + 1,
  );
  stage = "calendar form stays subject to confirmation";
  await send("帮我安排复杂计划，日期时间地点都还没确定");
  const calendarForm = page.locator('.task-form-card[data-choice-state="active"]').last();
  await calendarForm.waitFor();
  assert.equal(
    await calendarForm.getByLabel("活动内容", { exact: true }).inputValue(),
    "去公园散步",
  );
  await calendarForm.getByLabel("活动日期", { exact: true }).fill("2026-11-02");
  await calendarForm.getByLabel("开始时间", { exact: true }).fill("09:00");
  await calendarForm.getByLabel("活动地点", { exact: true }).fill("合成公园");
  await calendarForm.getByLabel("提前提醒（可选）", { exact: true }).selectOption("30");
  await calendarForm.getByRole("button", { name: "提交并继续", exact: true }).click();
  await page.locator('.agenda-card[data-status="pending"]').last().waitFor();
  await page.locator('.task-form-card[data-choice-state="closed"]').last().waitFor();
  await send("帮我规划复杂出行，几个条件都没确定");
  await page.locator('.task-form-card[data-choice-state="active"]').last().waitFor();
  stage = "mobile layout";
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => document.fonts.ready);
  assert.equal(
    await page
      .locator('.task-form-card[data-choice-state="active"]')
      .last()
      .evaluate((card) => {
        const table = card.querySelector("table")!,
          bounds = card.getBoundingClientRect();
        return (
          table.scrollWidth <= table.clientWidth + 1 &&
          [...card.querySelectorAll("input,select,textarea")].every(
            (control) => control.getBoundingClientRect().right <= bounds.right,
          )
        );
      }),
    true,
    "Form controls must fit without horizontal scrolling inside the message",
  );
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  const artifacts = path.join(root, "artifacts", "b3-planning");
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: path.join(artifacts, "chat-mobile.png"), fullPage: true });
  await page
    .locator('.task-form-card[data-choice-state="active"]')
    .last()
    .screenshot({ path: path.join(artifacts, "form-mobile.png") });
  await page.setViewportSize({ width: 1280, height: 980 });
  await page.screenshot({ path: path.join(artifacts, "chat-desktop.png"), fullPage: true });
  assert.deepEqual(errors, []);
  console.log(
    "[B3 browser] PASS: inline results, direct-Agent campus continuation, five-field forms and choices, submission without model calls, confirmation, recovery and mobile layout.",
  );
} catch (error) {
  console.error(`[B3 browser] FAILED at: ${stage}`);
  console.error(error instanceof Error ? error.message : "Synthetic browser failure");
  process.exitCode = 1;
} finally {
  await browser?.close();
  await web?.close();
  await memory.close();
  const cleanup = new PgMemoryDatabase(config);
  try {
    await cleanup.query("DELETE FROM users WHERE id=$1", [owner]);
  } finally {
    await cleanup.close();
  }
}
