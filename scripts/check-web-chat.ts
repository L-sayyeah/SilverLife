import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication } from "../src/app/chat-application.ts";
import { createChatServer } from "../src/app/chat-server.ts";
import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";
import { imageDataUrl } from "../tests/helpers/image-fixture.ts";

let stage = "setup";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function browserPath() {
  const candidates = process.env.WEB_BROWSER_PATH
    ? [process.env.WEB_BROWSER_PATH]
    : process.platform === "win32"
      ? [
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
        ]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      /* Try the next installed browser. */
    }
  }
  throw new Error("WEB_BROWSER_PATH_REQUIRED");
}
async function idle(page: Page, count: number) {
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll(".message.assistant").length >= expected &&
      (document.querySelector("#stop-button") as HTMLElement).hidden,
    count,
  );
}
async function createSaved(page: Page, title: string) {
  await page.locator("#new-chat").click();
  await page.locator("#new-title").fill(title);
  assert.equal(await page.locator("#save-session").isChecked(), true);
  await page.locator("#create-session-button").click();
  await page.waitForFunction(
    (expected) =>
      document.querySelector("#session-title")?.textContent === expected &&
      document.querySelector("#session-badge")?.textContent === "已保存",
    title,
  );
  await page.locator("#new-dialog").waitFor({ state: "hidden" });
}
async function send(page: Page, text: string) {
  await page.locator("#message-input").fill(text);
  await page.locator("#send-button").click();
}

async function main() {
  loadProjectEnv();
  const executablePath = await browserPath();
  const databaseOptions = readTestDatabaseOptions();
  const userId = `web_check_${randomUUID()}`;
  const memory = await preparePersistentMemory(databaseOptions, userId);
  const seen: AgentMessage[][] = [];
  const concurrent = new Map(
    ["并行等待A", "并行等待B", "并行等待C"].map((input) => [
      input,
      {
        started: deferred<void>(),
        result: deferred<ModelResponse>(),
        signal: undefined as AbortSignal | undefined,
      },
    ]),
  );
  const factory = prepareRuntimeFactory({
    offline: true,
    provider: {
      async generate(messages, _tools, options) {
        seen.push(structuredClone(messages));
        const last = messages.at(-1);
        if (last?.role === "tool")
          return {
            type: "final",
            content: JSON.parse(last.content).ok
              ? "演示提醒已创建，不会设置系统通知。"
              : "已拒绝操作，没有创建提醒",
          };
        const input = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        const latestUser = [...messages].reverse().find((m) => m.role === "user");
        if (latestUser?.images?.length) {
          for (const image of latestUser.images)
            assert.match(await options!.resolveImage!(image), /^data:image\/jpeg;base64,/u);
          return { type: "final", content: "图片已交给模拟模型，附件链路验收成功。" };
        }
        const pending = concurrent.get(input);
        if (pending) {
          pending.signal = options?.signal;
          pending.started.resolve();
          return new Promise<ModelResponse>((resolve, reject) => {
            const abort = () => reject(new Error("cancelled"));
            options!.signal!.addEventListener("abort", abort, { once: true });
            void pending.result.promise.then((value) => {
              options!.signal!.removeEventListener("abort", abort);
              resolve(value);
            });
          });
        }
        if (input.includes("等待测试"))
          return new Promise<never>((_resolve, reject) =>
            options!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), {
              once: true,
            }),
          );
        if (input.includes("提醒"))
          return {
            type: "tool_calls",
            calls: [
              {
                id: randomUUID(),
                name: "createReminder",
                argumentsJson: '{"time":"20:00","text":"synthetic reminder"}',
              },
            ],
          };
        return {
          type: "final",
          content:
            "可以从一道清淡的家常菜开始。\n\n**先准备食材**，再按步骤慢慢做。\n- 选择新鲜的食材\n- 少油少盐，按个人口味调整\n\n这是界面验收的模拟回复，不是真实菜谱检索结果。",
        };
      },
    },
  });
  const app = new ChatApplication({ factory, memory: async () => memory });
  const web = createChatServer({
    app,
    publicDir: path.join(path.dirname(PROJECT_ENV_PATH), "web"),
    demo: true,
  });
  let browser: Browser | undefined;
  try {
    const url = await web.listen(0);
    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: ["--disable-background-networking", "--no-first-run"],
    });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 980 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(15_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.name));
    const waitForProvider = async (input: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          concurrent.get(input)!.started.promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Synthetic provider did not start")), 15000);
          }),
        ]);
      } catch (error) {
        console.error(
          "[Web check] Synthetic UI:",
          JSON.stringify({
            title: await page.locator("#session-title").innerText(),
            messages: await page.locator("#messages").innerText(),
            notice: await page.locator("#notice-text").innerText(),
            pageErrors,
          }),
        );
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    stage = "initial UI and responsive layout";
    await page.goto(url + web.accessPath);
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
    assert.equal(await page.locator("#session-badge").textContent(), "已保存");
    const initialId = await page.evaluate(() => window.localStorage.getItem("silverlife.session"));
    assert.equal((await memory.sessions.get(memory.principal, initialId!)).id, initialId);
    const artifacts = path.join(path.dirname(PROJECT_ENV_PATH), "logs", "web-check");
    await mkdir(artifacts, { recursive: true });
    await page.screenshot({ path: path.join(artifacts, "desktop-welcome.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: path.join(artifacts, "mobile-welcome.png"), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 980 });

    stage = "image drafts, session isolation, model input and persistent reload";
    await createSaved(page, "图片验收会话");
    const imageSessionId = await page.evaluate(() =>
      window.localStorage.getItem("silverlife.session"),
    );
    const imageFile = {
      name: "synthetic.png",
      mimeType: "image/png",
      buffer: Buffer.from(imageDataUrl.split(",")[1]!, "base64"),
    };
    await page.locator("#image-input").setInputFiles(imageFile);
    await page.locator(".image-draft").waitFor();
    await createSaved(page, "图片草稿隔离");
    assert.equal(await page.locator(".image-draft").count(), 0);
    await page.locator(".session-item").filter({ hasText: "图片验收会话" }).click();
    await page.locator(".image-draft").waitFor();
    await page.locator(".image-draft .text-button").click();
    assert.equal(await page.locator(".image-draft").count(), 0);
    await page.locator("#image-input").setInputFiles(imageFile);
    await page.locator(".image-draft").waitFor();
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
    await send(page, "图片验收：请简单说明照片里的内容");
    await idle(page, 1);
    assert.match(await page.locator(".message.assistant").innerText(), /附件链路验收成功/);
    assert.equal(await page.locator(".message-images img").count(), 1);
    const imageSnapshot = await memory.contextStore.loadCurrent(memory.principal, imageSessionId!);
    assert.doesNotMatch(JSON.stringify(imageSnapshot), /base64/);
    assert.equal(imageSnapshot!.messages[0]!.role, "user");
    await page.reload();
    await page.locator(".message-images img").waitFor();
    await page.waitForFunction(
      () => (document.querySelector(".message-images img") as HTMLImageElement)?.naturalWidth > 0,
    );
    await page.locator(".message-images button").click();
    await page.locator("#image-viewer").waitFor();
    await page.locator('[data-close-dialog="image-viewer"]').click();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: path.join(artifacts, "mobile-image-chat.png"), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 980 });

    stage = "saved session and explicit profile creation";
    await createSaved(page, "浏览器验收会话");
    const firstSessionId = await page.evaluate(() =>
      window.localStorage.getItem("silverlife.session"),
    );
    await page.locator("#open-memory").click();
    await page.locator("#profile-text").fill("测试偏好：喜欢清淡的家常菜");
    await page.locator("#save-profile-button").click();
    await page.locator(".profile-item").filter({ hasText: "测试偏好" }).waitFor();
    await page.locator('[data-close-dialog="memory-dialog"]').click();
    await send(page, "测试一下食谱推荐");
    await idle(page, 1);
    assert.match(JSON.stringify(seen.at(-1)), /测试偏好/);
    const snapshot = await memory.contextStore.loadCurrent(memory.principal, firstSessionId!);
    assert.doesNotMatch(JSON.stringify(snapshot), /应用读取的记忆资料|测试偏好/);

    stage = "reload saved conversation";
    await page.reload();
    await page.locator(".message.assistant").waitFor();
    assert.match(await page.locator("#messages").innerText(), /食谱推荐/);
    stage = "decline and approve real Executor approval requests";
    await send(page, "测试提醒，先拒绝");
    await page.locator(".approval-actions button").filter({ hasText: "拒绝" }).click();
    await idle(page, 2);
    assert.match(await page.locator("#messages").innerText(), /没有创建提醒/);
    await send(page, "再次测试提醒，这次确认");
    await page.locator(".approval-actions button").filter({ hasText: "确认执行" }).click();
    await idle(page, 3);
    assert.match(await page.locator("#messages").innerText(), /演示提醒已创建/u);
    await page.screenshot({
      path: path.join(artifacts, "desktop-conversation.png"),
      fullPage: true,
    });

    stage = "browser cancellation";
    await send(page, "等待测试，取消这次请求");
    await page.locator("#stop-button").click();
    await idle(page, 4);
    assert.match(await page.locator(".message.assistant").last().innerText(), /取消|停止|未完成/u);

    stage = "user export and profile forgetting";
    await page.locator("#open-memory").click();
    await page.locator(".profile-item").waitFor();
    const downloading = page.waitForEvent("download");
    await page.locator("#export-data").click();
    const download = await downloading;
    const exported = JSON.parse(await readFile((await download.path())!, "utf8"));
    assert.equal(exported.userId, userId);
    assert.equal(exported.profiles.length, 1);
    page.once("dialog", (dialog) => {
      void dialog.accept();
    });
    await page.locator(".profile-item button").filter({ hasText: "忘记" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".profile-item").length === 0);
    await page.locator('[data-close-dialog="memory-dialog"]').click();

    stage = "explicit cross-session recall";
    await createSaved(page, "历史召回验收");
    await page.locator("#recall-history").check();
    await send(page, "回忆之前的食谱推荐");
    await idle(page, 1);
    assert.match(JSON.stringify(seen.at(-1)), /测试一下食谱推荐/u);
    assert.doesNotMatch(JSON.stringify(seen.at(-1)), /测试偏好/);
    const currentId = await page.evaluate(() => window.localStorage.getItem("silverlife.session"));
    const recalled = await memory.contextStore.loadCurrent(memory.principal, currentId!);
    assert.doesNotMatch(JSON.stringify(recalled), /测试一下食谱推荐|应用读取的记忆资料/u);

    stage = "explicit temporary chat and default after deletion";
    await page.locator("#new-chat").click();
    assert.equal(await page.locator("#save-session").isChecked(), true);
    await page.locator("#save-session").uncheck();
    await page.locator("#new-title").fill("临时会话验收");
    await page.locator("#create-session-button").click();
    await page.waitForFunction(
      () => document.querySelector("#session-badge")?.textContent === "临时聊天",
    );
    const temporaryId = await page.evaluate(() =>
      window.localStorage.getItem("silverlife.session"),
    );
    await assert.rejects(
      memory.sessions.get(memory.principal, temporaryId!),
      /SESSION_NOT_FOUND_OR_FORBIDDEN/,
    );
    await page.reload();
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
    assert.equal(await page.locator("#session-badge").textContent(), "临时聊天");
    await page.locator("#new-chat").click();
    assert.equal(await page.locator("#save-session").isChecked(), true);
    await page.locator('[data-close-dialog="new-dialog"]').click();
    page.once("dialog", (dialog) => {
      void dialog.accept();
    });
    await page.locator("#delete-session").click();
    await page.waitForFunction(
      () => document.querySelector("#session-badge")?.textContent === "已保存",
    );
    const afterDeleteId = await page.evaluate(() =>
      window.localStorage.getItem("silverlife.session"),
    );
    assert.equal((await memory.sessions.get(memory.principal, afterDeleteId!)).id, afterDeleteId);

    stage = "parallel conversations, independent drafts, cancellation and background replies";
    await createSaved(page, "并行会话A");
    const parallelA = await page.evaluate(() => window.localStorage.getItem("silverlife.session"));
    await send(page, "并行等待A");
    await waitForProvider("并行等待A");
    await createSaved(page, "并行会话B");
    const parallelB = await page.evaluate(() => window.localStorage.getItem("silverlife.session"));
    await send(page, "并行等待B");
    await waitForProvider("并行等待B");
    assert.equal(concurrent.get("并行等待A")!.signal?.aborted, false);
    assert.equal(concurrent.get("并行等待B")!.signal?.aborted, false);
    const choose = async (title: string) => {
      await page.locator("#session-list button").filter({ hasText: title }).click();
      await page.waitForFunction(
        (title) => document.querySelector("#session-title")?.textContent === title,
        title,
      );
    };
    await page.screenshot({ path: path.join(artifacts, "parallel-conversations.png") });
    await page.locator("#message-input").fill("B尚未发送的草稿");
    await choose("并行会话A");
    assert.equal(await page.locator("#stop-button").isVisible(), true);
    assert.match(await page.locator("#messages").innerText(), /并行等待A/u);
    assert.doesNotMatch(await page.locator("#messages").innerText(), /并行等待B/u);
    await page.locator("#message-input").fill("A尚未发送的草稿");
    await choose("并行会话B");
    assert.equal(await page.locator("#message-input").inputValue(), "B尚未发送的草稿");
    assert.equal(await page.locator("#send-button").isDisabled(), true);
    await choose("并行会话A");
    assert.equal(await page.locator("#message-input").inputValue(), "A尚未发送的草稿");
    await page.locator("#stop-button").click();
    await idle(page, 1);
    assert.equal(concurrent.get("并行等待A")!.signal?.aborted, true);
    assert.equal(concurrent.get("并行等待B")!.signal?.aborted, false);
    await send(page, "并行等待C");
    await waitForProvider("并行等待C");
    await choose("并行会话B");
    concurrent.get("并行等待C")!.result.resolve({ type: "final", content: "并行A第二轮独立答案" });
    await page
      .locator('#session-list button[data-unread="true"]')
      .filter({ hasText: "并行会话A" })
      .waitFor();
    assert.equal(await page.locator("#stop-button").isVisible(), true);
    assert.equal(await page.locator("#progress").isVisible(), true);
    assert.equal(await page.locator("#send-button").isDisabled(), true);
    assert.doesNotMatch(await page.locator("#messages").innerText(), /并行A第二轮独立答案/u);
    assert.equal(concurrent.get("并行等待B")!.signal?.aborted, false);
    await choose("并行会话A");
    await page.getByText("并行A第二轮独立答案", { exact: true }).waitFor();
    concurrent.get("并行等待B")!.result.resolve({ type: "final", content: "并行B独立答复" });
    await page
      .locator('#session-list button[data-unread="true"]')
      .filter({ hasText: "并行会话B" })
      .waitFor();
    assert.equal(await page.locator("#session-title").innerText(), "并行会话A");
    assert.doesNotMatch(await page.locator("#messages").innerText(), /并行B独立答复/u);
    await choose("并行会话B");
    await page.getByText("并行B独立答复", { exact: true }).waitFor();
    assert.equal(await page.locator("#message-input").inputValue(), "B尚未发送的草稿");
    assert.equal(await page.locator("#stop-button").isVisible(), false);
    assert.equal(await page.locator("#send-button").isEnabled(), true);
    const parallelHistory = await memory.conversations.getCompletedHistory(
      memory.principal,
      parallelB!,
    );
    assert.equal(parallelHistory.length, 2);
    assert.match(JSON.stringify(parallelHistory), /并行等待B/u);
    assert.doesNotMatch(JSON.stringify(parallelHistory), /并行等待A/u);
    const parallelSnapshot = await memory.contextStore.loadCurrent(memory.principal, parallelB!);
    assert.doesNotMatch(JSON.stringify(parallelSnapshot), /并行等待A/u);

    stage = "approval stays with its originating conversation while another chat completes";
    await choose("并行会话A");
    await send(page, "创建一个提醒");
    await page.locator("#approval-host .approval").waitFor();
    await choose("并行会话B");
    assert.equal(await page.locator("#approval-host .approval").count(), 0);
    await send(page, "你好，继续普通聊天");
    await idle(page, 2);
    await choose("并行会话A");
    await page.locator("#approval-host").getByRole("button", { name: "拒绝", exact: true }).click();
    await idle(page, 3);
    assert.match(await page.locator(".message.assistant").last().innerText(), /已拒绝操作/u);
    assert.equal(await page.locator("#session-title").innerText(), "并行会话A");
    assert.equal(
      (await memory.conversations.getCompletedHistory(memory.principal, parallelA!)).length,
      4,
    );

    stage = "an older message load cannot override the latest session selection";
    const held = deferred<void>(),
      release = deferred<void>();
    const delayedMessages = `**/api/sessions/${parallelB}/messages`;
    await page.route(delayedMessages, async (route) => {
      held.resolve();
      await release.promise;
      await route.continue();
    });
    await page.locator("#session-list button").filter({ hasText: "并行会话B" }).click();
    await held.promise;
    await choose("并行会话A");
    const loaded = page.waitForResponse((r) => r.url().endsWith(`/sessions/${parallelB}/messages`));
    release.resolve();
    await (await loaded).finished();
    assert.equal(await page.locator("#session-title").innerText(), "并行会话A");
    assert.doesNotMatch(await page.locator("#messages").innerText(), /并行B独立答复/u);
    await page.unroute(delayedMessages);
    await choose("并行会话B");
    assert.equal(await page.locator("#session-title").innerText(), "并行会话B");
    await page.reload();
    await page.getByText("并行B独立答复", { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("#messages").innerText(), /并行等待A/u);

    stage = "missing or unavailable database";
    for (const unavailable of [false, true]) {
      const fallback = createChatServer({
        app: new ChatApplication({
          factory: prepareRuntimeFactory({
            offline: true,
            provider: {
              async generate() {
                return { type: "final", content: "synthetic" };
              },
            },
          }),
          ...(unavailable
            ? {
                memory: async () => {
                  throw new Error("synthetic database outage");
                },
              }
            : {}),
        }),
        publicDir: path.join(path.dirname(PROJECT_ENV_PATH), "web"),
      });
      const fallbackPage = await browser.newPage();
      try {
        const fallbackUrl = await fallback.listen(0);
        await fallbackPage.goto(fallbackUrl + fallback.accessPath);
        if (unavailable) {
          await fallbackPage.locator("#notice").waitFor({ state: "visible" });
          assert.match(await fallbackPage.locator("#notice-text").innerText(), /数据库连接/);
          assert.equal(await fallbackPage.locator("#send-button").isDisabled(), true);
          assert.equal(await fallbackPage.locator("#session-list .session-item").count(), 0);
          assert.equal(
            await fallbackPage.evaluate(() => window.localStorage.getItem("silverlife.session")),
            null,
          );
          await fallbackPage.locator("#new-chat").click();
          assert.equal(await fallbackPage.locator("#save-session").isChecked(), true);
          await fallbackPage.locator("#save-session").uncheck();
          await fallbackPage.locator("#create-session-button").click();
        }
        await fallbackPage.waitForFunction(
          () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
        );
        assert.equal(await fallbackPage.locator("#session-badge").textContent(), "临时聊天");
        if (!unavailable) {
          await fallbackPage.locator("#image-input").setInputFiles(imageFile);
          await fallbackPage.locator(".image-draft").waitFor();
          await fallbackPage.waitForFunction(
            () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
          );
          await fallbackPage.locator("#send-button").click();
          await idle(fallbackPage, 1);
          assert.match(await fallbackPage.locator(".message.user").innerText(), /发来的图片/);
          assert.equal(await fallbackPage.locator(".message-images img").count(), 1);
          await fallbackPage.locator("#new-chat").click();
          assert.equal(await fallbackPage.locator("#save-session").isDisabled(), true);
          assert.equal(await fallbackPage.locator("#save-session").isChecked(), false);
        }
      } finally {
        await fallbackPage.close();
        await fallback.close();
      }
    }
    assert.deepEqual(pageErrors, []);
    console.log(
      "[Web check] PASS: image upload/drafts/preview/reload and image-only temporary chat, parallel conversations, independent drafts/cancel/approvals, background persistence, stale selection protection, desktop/mobile, M3/M4 isolation, export and forget.",
    );
    console.log(`[Web check] Screenshots: ${artifacts}`);
  } finally {
    await browser?.close();
    await web.close();
    await memory.close();
    const cleanup = new PgMemoryDatabase(databaseOptions);
    try {
      await cleanup.query("DELETE FROM users WHERE id=$1", [userId]);
    } finally {
      await cleanup.close();
    }
  }
}
await main().catch((error: unknown) => {
  console.error(`[Web check] FAILED at: ${stage}`);
  if (error instanceof Error)
    console.error(
      error.name,
      error.stack
        ?.split("\n")
        .find((line) => line.includes("check-web-chat.ts"))
        ?.trim() ?? "",
    );
  process.exitCode = 1;
});
