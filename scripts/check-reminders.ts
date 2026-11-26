import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout } from "node:timers/promises";
import { chromium, type Browser } from "playwright-core";
import webpush from "web-push";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication } from "../src/app/chat-application.ts";
import { createChatServer } from "../src/app/chat-server.ts";

loadProjectEnv();
const options = readTestDatabaseOptions(),
  owner = `b2_browser_${randomUUID()}`,
  root = path.dirname(PROJECT_ENV_PATH);
let stage = "setup",
  browser: Browser | undefined,
  web: ReturnType<typeof createChatServer> | undefined,
  child: ChildProcess | undefined;
const memory = await preparePersistentMemory(options, owner);
try {
  const app = new ChatApplication({
    memory: async () => memory,
    pushPublicKey: webpush.generateVAPIDKeys().publicKey,
    factory: prepareRuntimeFactory({
      offline: true,
      provider: {
        async generate(messages) {
          if (messages.at(-1)?.role === "tool")
            return { type: "final", content: "请核对本条消息中的计划和准时提醒，确认后保存。" };
          const text = [...messages].reverse().find((m) => m.role === "user")!.content ?? "",
            date = /\d{4}-\d{2}-\d{2}/.exec(text)![0],
            time = /\d{2}:\d{2}/.exec(text)![0];
          return {
            type: "tool_calls",
            calls: [
              {
                id: randomUUID(),
                name: "createCalendarEvent",
                argumentsJson: JSON.stringify({
                  title: "B2 合成上课提醒",
                  dateExpression: date,
                  time,
                  reminderMinutesBefore: 0,
                }),
              },
            ],
          };
        },
      },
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
        /* Next installed browser. */
      }
  if (!executable) throw new Error("WEB_BROWSER_PATH_REQUIRED");
  browser = await chromium.launch({
    headless: true,
    executablePath: executable,
    args: ["--disable-background-networking", "--no-first-run"],
  });
  const context = await browser.newContext({
      viewport: { width: 1440, height: 980 },
      reducedMotion: "reduce",
    }),
    errors: string[] = [];
  let page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url + web.accessPath);
  await page.waitForFunction(
    () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
  );
  const when = new Date(Date.now() + 600_000),
    parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(when)
        .map((p) => [p.type, p.value]),
    );
  stage = "chat confirmation with a real stored reminder";
  await page
    .locator("#message-input")
    .fill(
      `帮我安排 ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} 上课，准时提醒`,
    );
  await page.locator("#send-button").click();
  const card = page.locator(
    ".message.assistant .message-actions .agenda-card[data-status=pending]",
  );
  await card.waitFor();
  assert.match(await card.innerText(), /提醒：准时/);
  await card.getByRole("button", { name: "确认", exact: true }).click();
  await page.locator(".agenda-card[data-status=completed]").waitFor();
  const job = (await memory.db.query("SELECT id FROM reminder_jobs WHERE user_id=$1", [owner]))
    .rows[0]!;
  assert.ok(job);
  await page.locator("#open-reminders").click();
  await page.getByText("暂时没有到期通知。", { exact: true }).waitFor();
  await page.locator('[data-close-dialog="reminders-dialog"]').click();
  await page.close();
  stage = "independent worker generates notification with the page closed";
  await memory.db.query(
    "UPDATE reminder_jobs SET due_at=now()-interval '1 second',expires_at=now()+interval '15 minutes' WHERE id=$1 AND user_id=$2",
    [job.id, owner],
  );
  child = spawn(process.execPath, ["--import", "tsx", "src/workers/reminders.ts"], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      WEB_TEST_DATABASE: "1",
      REMINDERS_OWNER_ID: owner,
      PUSH_VAPID_PUBLIC_KEY: "",
      PUSH_VAPID_PRIVATE_KEY: "",
      PUSH_VAPID_SUBJECT: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let workerErrors = "";
  child.stderr?.on("data", (chunk) => {
    workerErrors += String(chunk);
  });
  child.stdout?.resume();
  for (let i = 0; i < 100; i++) {
    if (
      (await memory.db.query("SELECT 1 FROM notifications WHERE user_id=$1", [owner])).rows.length
    )
      break;
    if (child.exitCode !== null) throw new Error("WORKER_EXITED");
    await setTimeout(200);
  }
  assert.equal(
    (
      await memory.db.query("SELECT count(*)::int AS n FROM notifications WHERE user_id=$1", [
        owner,
      ])
    ).rows[0]!.n,
    1,
  );
  assert.equal(workerErrors, "");
  stage = "notification center, denied permission, read and snooze";
  await context.grantPermissions([], { origin: url });
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url + web.accessPath);
  await page.locator("#reminder-badge").waitFor({ state: "visible" });
  await page.locator("#open-reminders").click();
  await page.getByText(/后台提醒服务运行中/).waitFor();
  await page.getByText(/通知权限已被拒绝/).waitFor();
  assert.ok(await page.locator("#enable-push").isDisabled());
  const notification = page.locator("#reminder-list .agenda-card").first();
  await notification.getByRole("button", { name: "10分钟后再提醒", exact: true }).click();
  await page
    .locator("#reminders-dialog .dialog-notice")
    .getByText("已安排30分钟后再提醒", { exact: true })
    .waitFor();
  assert.equal(
    (
      await memory.db.query(
        "SELECT count(*)::int AS n FROM reminder_jobs WHERE user_id=$1 AND job_key LIKE 'snooze:%'",
        [owner],
      )
    ).rows[0]!.n,
    1,
  );
  await page.locator("#refresh-reminders").click();
  await page.waitForFunction(() =>
    document.querySelector("#reminder-list")?.textContent?.includes("已读"),
  );
  const artifacts = path.join(root, "logs", "reminders-check");
  await mkdir(artifacts, { recursive: true });
  await page.screenshot({ path: path.join(artifacts, "reminders-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: path.join(artifacts, "reminders-mobile.png"), fullPage: true });
  await page.reload();
  await page.locator("#open-reminders").click();
  await page.getByText(/已读/).first().waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "[Reminders check] PASS: real Runtime/Executor, PostgreSQL, independent Worker process with page closed, notification center, denied permission, read/snooze and reload.",
  );
  console.log(
    "[Reminders check] Browser push service delivery is NOT simulated as real device evidence.",
  );
  console.log(`[Reminders check] Screenshots: ${artifacts}`);
} catch (error) {
  console.error(`[Reminders check] FAILED at: ${stage}`);
  if (error instanceof Error && /^(locator|page|browser)/.test(error.message))
    console.error(error.message.split("\n").slice(0, 7).join("\n"));
  if (error instanceof Error)
    console.error(
      error.stack
        ?.split("\n")
        .filter((l) => l.includes("check-reminders.ts"))
        .slice(0, 2)
        .join("\n"),
    );
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    child.kill("SIGTERM");
    await exited;
  }
  await browser?.close();
  await web?.close();
  await memory.close();
  const db = new PgMemoryDatabase(options);
  try {
    await db.query("DELETE FROM users WHERE id=$1", [owner]);
  } finally {
    await db.close();
  }
}
