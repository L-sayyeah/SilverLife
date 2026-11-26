import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../src/app/persistent-memory.ts";
import { AgendaService } from "../src/domains/agenda/service.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication } from "../src/app/chat-application.ts";
import { createChatServer } from "../src/app/chat-server.ts";
import type { LLMProvider } from "../src/llm/provider.ts";

let stage = "setup";
const provider: LLMProvider = {
  async generate(messages) {
    if (messages.at(-1)?.role === "tool")
      return { type: "final", content: "请核对下方卡片，确认后才会保存。" };
    const input = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    return {
      type: "tool_calls",
      calls: [
        {
          id: randomUUID(),
          ...(input.includes("备忘录")
            ? {
                name: "createNote",
                argumentsJson: JSON.stringify({
                  title: "出游清单",
                  content: "带水和帽子<img src=x onerror=alert(1)>",
                }),
              }
            : {
                name: "createCalendarEvent",
                argumentsJson: JSON.stringify({
                  title: "北海公园游玩",
                  dateExpression: "下周日",
                  location: "北海公园",
                }),
              }),
        },
      ],
    };
  },
};
async function browserPath() {
  for (const candidate of process.env.WEB_BROWSER_PATH
    ? [process.env.WEB_BROWSER_PATH]
    : process.platform === "win32"
      ? [
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
        ]
      : ["/usr/bin/chromium", "/usr/bin/google-chrome"]) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      /* Next installed browser. */
    }
  }
  throw new Error("WEB_BROWSER_PATH_REQUIRED");
}
async function send(page: Page, input: string) {
  const previous = await page.locator(".message.assistant").count();
  await page.locator("#message-input").fill(input);
  await page.locator("#send-button").click();
  await page.waitForFunction(
    (previous) =>
      (document.querySelector("#stop-button") as HTMLElement).hidden &&
      document.querySelectorAll(".message.assistant").length > previous,
    previous,
  );
}
async function api(page: Page, route: string, method = "GET", body?: unknown) {
  return page.evaluate(
    async ({ route, method, body }) => {
      const boot = await (await fetch("/api/bootstrap")).json();
      const r = await fetch(route, {
        method,
        headers: { "Content-Type": "application/json", "X-SilverLife-CSRF": boot.csrf },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: r.status, body: await r.json() };
    },
    { route, method, body },
  );
}
async function inlineCard(page: Page, id: string) {
  const result = await page.waitForFunction((id) => {
    const cards = document.querySelectorAll(`[data-action-id="${id}"]`);
    const message = cards[0]?.closest<HTMLElement>(".message.assistant");
    if (!message) return false;
    return {
      count: cards.length,
      requestId: message.dataset.requestId,
      text: message.querySelector(".message-text")!.textContent,
      embedded: Boolean(
        message.querySelector(`.message-body .message-actions > [data-action-id="${id}"]`),
      ),
    };
  }, id);
  const value = await result.jsonValue();
  await result.dispose();
  assert.ok(value);
  const { count, embedded, ...origin } = value;
  assert.equal(count, 1);
  assert.ok(embedded);
  return origin;
}
async function main() {
  loadProjectEnv();
  const options = readTestDatabaseOptions();
  const userId = `b1_web_${randomUUID()}`;
  let now = new Date("2026-10-23T08:00:00.000Z");
  const clock = () => new Date(now);
  let memory = await preparePersistentMemory(options, userId);
  memory = { ...memory, agenda: new AgendaService(memory.db, userId, clock) };
  let web: ReturnType<typeof createChatServer> | undefined;
  let browser: Browser | undefined;
  const start = async (port = 0) => {
    const app = new ChatApplication({
      clock,
      memory: async () => memory,
      factory: prepareRuntimeFactory({ offline: true, provider }),
    });
    web = createChatServer({
      app,
      publicDir: path.join(path.dirname(PROJECT_ENV_PATH), "web"),
      demo: true,
    });
    return web.listen(port);
  };
  try {
    const url = await start();
    browser = await chromium.launch({
      headless: true,
      executablePath: await browserPath(),
      args: ["--disable-background-networking", "--no-first-run"],
    });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 980 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(url + web!.accessPath);
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
    stage = "Agent pending action";
    await send(page, "我想下周日去北海公园游玩");
    const card = page.locator(".agenda-card[data-status=pending]").first();
    await card.waitFor();
    const id = (await card.getAttribute("data-action-id"))!;
    const firstOrigin = await inlineCard(page, id);
    assert.ok(firstOrigin.requestId);
    assert.match(firstOrigin.text!, /请核对/u);
    assert.equal((await memory.agenda.listEvents("2026-11-01", "2026-11-01")).items.length, 0);
    assert.match(await card.innerText(), /2026-11-01/);
    stage = "edit, revalidate and confirm";
    await card.getByRole("button", { name: "编辑", exact: true }).click();
    await card.locator('[data-field="title"]').fill("北海公园散步计划");
    await card.locator('[data-field="time"]').fill("09:00");
    await card.getByRole("button", { name: "保存修改并重新核对" }).click();
    await page.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-action-id="${id}"]`)
          ?.textContent?.includes("北海公园散步计划"),
      id,
    );
    assert.equal(
      (await api(page, `/api/actions/${id}/confirm`, "POST", { expectedVersion: 1 })).status,
      409,
    );
    await page
      .locator(`[data-action-id="${id}"]`)
      .getByRole("button", { name: "确认", exact: true })
      .click();
    await page.locator(`[data-action-id="${id}"][data-status=completed]`).waitFor();
    assert.deepEqual(await inlineCard(page, id), firstOrigin);
    assert.equal((await memory.agenda.listEvents("2026-11-01", "2026-11-01")).items.length, 1);
    assert.equal(
      (await api(page, `/api/actions/${id}/confirm`, "POST", { expectedVersion: 2 })).status,
      200,
    );
    assert.equal(
      (
        await api(page, `/api/actions/${id}`, "PATCH", {
          expectedVersion: 2,
          changes: { userId: "other" },
        })
      ).status,
      409,
    );
    stage = "calendar and official holiday coverage";
    await page.locator("#open-calendar").click();
    await page.locator("#calendar-month").fill("2026-11");
    await page.locator("#calendar-month").dispatchEvent("change");
    await page.locator('[data-date="2026-11-01"]').click();
    await page
      .locator("#calendar-events")
      .getByRole("button", { name: /北海公园散步计划/ })
      .waitFor();
    assert.match(await page.locator("#calendar-selected").innerText(), /11月1日.*星期日.*1项安排/u);
    assert.equal(
      await page.locator('[data-date="2026-11-01"]').getAttribute("aria-pressed"),
      "true",
    );
    const artifacts = path.join(path.dirname(PROJECT_ENV_PATH), "logs", "agenda-check");
    await mkdir(artifacts, { recursive: true });
    await page.screenshot({ path: path.join(artifacts, "calendar-desktop.png"), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: path.join(artifacts, "calendar-mobile.png"), fullPage: true });
    await page.locator('[data-date="2026-11-01"]').click();
    const selectedHeading = await page.locator("#calendar-selected").boundingBox();
    assert.ok(selectedHeading && selectedHeading.y >= 0 && selectedHeading.y < 750);
    await page.screenshot({ path: path.join(artifacts, "calendar-day-mobile.png") });
    await page.setViewportSize({ width: 1440, height: 980 });
    await page.locator("#calendar-month").fill("2026-01");
    await page.locator("#calendar-month").dispatchEvent("change");
    await page.locator('[data-date="2026-01-04"]').waitFor();
    assert.match(await page.locator('[data-date="2026-01-04"]').innerText(), /调休上班/);
    await page.locator("#calendar-month").fill("2027-01");
    await page.locator("#calendar-month").dispatchEvent("change");
    await page.waitForFunction(() =>
      document.querySelector("#calendar-coverage")?.textContent?.includes("尚未核实"),
    );
    await page.locator('[data-close-dialog="calendar-dialog"]').click();
    stage = "notes: cancel, create, edit and delete";
    await send(page, "帮我保存一条备忘录，带水和帽子");
    const pending = page.locator(".agenda-card[data-status=pending]").first();
    const noteId = (await pending.getAttribute("data-action-id"))!;
    const noteOrigin = await inlineCard(page, noteId);
    assert.notEqual(noteOrigin.requestId, firstOrigin.requestId);
    assert.deepEqual(await inlineCard(page, id), firstOrigin);
    await pending.getByRole("button", { name: "取消", exact: true }).click();
    await page.waitForFunction(() => !document.querySelector(".agenda-card[data-status=pending]"));
    assert.equal((await memory.agenda.searchNotes()).items.length, 0);
    assert.deepEqual(await inlineCard(page, noteId), noteOrigin);
    await page.screenshot({
      path: path.join(artifacts, "message-cards-desktop.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileCard = await page.locator(`[data-action-id="${noteId}"]`).boundingBox();
    assert.ok(mobileCard && mobileCard.x >= 0 && mobileCard.x + mobileCard.width <= 390);
    await page.screenshot({
      path: path.join(artifacts, "message-cards-mobile.png"),
      fullPage: true,
    });
    await page.setViewportSize({ width: 1440, height: 980 });
    stage = "note create";
    await send(page, "再保存一条备忘录，带水和帽子");
    await page
      .locator(".agenda-card[data-status=pending]")
      .first()
      .getByRole("button", { name: "确认", exact: true })
      .click();
    await page.waitForFunction(() => !document.querySelector(".agenda-card[data-status=pending]"));
    await page.locator("#open-notes").click();
    await page.locator("#notes-list .note-excerpt").waitFor();
    await page.screenshot({ path: path.join(artifacts, "notes-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: path.join(artifacts, "notes-mobile.png") });
    await page.setViewportSize({ width: 1440, height: 980 });
    await page
      .locator("#notes-list")
      .getByRole("button", { name: /出游清单/ })
      .click();
    await page.locator("#agenda-detail-dialog").waitFor({ state: "visible" });
    assert.match(await page.locator("#agenda-detail-body").innerText(), /<img/);
    assert.equal(await page.locator("#agenda-detail-body img").count(), 0);
    stage = "note edit";
    await page
      .locator("#agenda-detail-body")
      .getByRole("button", { name: "修改", exact: true })
      .click();
    await page.locator('#agenda-detail-body [data-field="content"]').fill("带水、帽子和纸巾");
    await page
      .locator("#agenda-detail-body")
      .getByRole("button", { name: "保存修改并重新核对" })
      .click();
    const editedNoteId = (await page
      .locator(".agenda-card[data-status=pending]")
      .getAttribute("data-action-id"))!;
    const uiOrigin = await inlineCard(page, editedNoteId);
    assert.equal(uiOrigin.text, "请核对这项操作。");
    await page
      .locator(".agenda-card[data-status=pending]")
      .first()
      .getByRole("button", { name: "确认", exact: true })
      .click();
    await page.waitForFunction(() => !document.querySelector(".agenda-card[data-status=pending]"));
    assert.equal(
      ((await memory.agenda.searchNotes()).items[0]!.data as { content: string }).content,
      "带水、帽子和纸巾",
    );
    await page.locator("#open-notes").click();
    await page
      .locator("#notes-list")
      .getByRole("button", { name: /出游清单/ })
      .click();
    await page
      .locator("#agenda-detail-body")
      .getByRole("button", { name: "删除", exact: true })
      .click();
    await page
      .locator(".agenda-card[data-status=pending]")
      .first()
      .getByRole("button", { name: "确认", exact: true })
      .click();
    await page.waitForFunction(() => !document.querySelector(".agenda-card[data-status=pending]"));
    assert.equal((await memory.agenda.searchNotes()).items.length, 0);
    stage = "expiry and forged request boundaries";
    await send(page, "再记一条备忘录");
    const expiredId = (await page
      .locator(".agenda-card[data-status=pending]")
      .first()
      .getAttribute("data-action-id"))!;
    now = new Date(now.getTime() + 660_000);
    await page
      .locator(`[data-action-id="${expiredId}"]`)
      .getByRole("button", { name: "刷新状态" })
      .click();
    await page.locator(".agenda-card[data-status=expired]").first().waitFor();
    assert.equal(
      (await api(page, `/api/actions/${randomUUID()}/confirm`, "POST", { expectedVersion: 1 }))
        .status,
      404,
    );
    assert.equal(
      (
        await api(page, `/api/actions/${id}/confirm`, "POST", {
          expectedVersion: 2,
          approved: true,
        })
      ).status,
      400,
    );
    stage = "older message pagination and restart retain card origins";
    const sessionId = (await memory.agenda.getAction(id)).sessionId!;
    for (let i = 0; i < 26; i++) {
      const requestId = randomUUID();
      await memory.conversations.startTurn(memory.principal, sessionId, {
        requestId,
        input: `分页测试 ${i}`,
      });
      await memory.conversations.finishTurn(memory.principal, sessionId, {
        requestId,
        status: "completed",
        output: `分页回复 ${i}`,
      });
    }
    await send(page, "重启前保存一条备忘录");
    const restoredDraftId = (await page
      .locator(".agenda-card[data-status=pending]")
      .first()
      .getAttribute("data-action-id"))!;
    const restoredOrigin = await inlineCard(page, restoredDraftId);
    const port = Number(new URL(url).port);
    await web!.close();
    web = undefined;
    memory = await preparePersistentMemory(options, userId);
    memory = { ...memory, agenda: new AgendaService(memory.db, userId, clock) };
    await start(port);
    await page.reload();
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
    await page.locator(`[data-action-id="${restoredDraftId}"][data-status=pending]`).waitFor();
    assert.equal(await page.locator(`[data-action-id="${id}"]`).count(), 0);
    assert.deepEqual(await inlineCard(page, restoredDraftId), restoredOrigin);
    await page.locator("#older-messages").click();
    await page.locator(`[data-action-id="${id}"][data-status=completed]`).waitFor();
    assert.deepEqual(await inlineCard(page, id), firstOrigin);
    assert.deepEqual(await inlineCard(page, noteId), noteOrigin);
    assert.deepEqual(await inlineCard(page, editedNoteId), uiOrigin);
    await page
      .locator(`[data-action-id="${restoredDraftId}"]`)
      .getByRole("button", { name: "确认", exact: true })
      .click();
    await page.locator(`[data-action-id="${restoredDraftId}"][data-status=completed]`).waitFor();
    assert.deepEqual(await inlineCard(page, restoredDraftId), restoredOrigin);
    assert.equal((await memory.agenda.searchNotes()).items.length, 1);
    assert.equal((await memory.agenda.listEvents("2026-11-01", "2026-11-01")).items.length, 1);
    assert.deepEqual(errors, []);
    console.log(
      "[Agenda check] PASS: real Runtime/Executor + PostgreSQL + browser; inline cards, separate reply ownership, pagination, confirmation, editing, cancel, notes CRUD, calendar, holiday coverage, expiry, duplicate submits and process restart.",
    );
    console.log(`[Agenda check] Screenshots: ${artifacts}`);
  } finally {
    await browser?.close();
    await web?.close();
    await memory.close();
    const cleanup = new PgMemoryDatabase(options);
    try {
      await cleanup.query("DELETE FROM users WHERE id=$1", [userId]);
    } finally {
      await cleanup.close();
    }
  }
}
await main().catch((error) => {
  console.error(`[Agenda check] FAILED at: ${stage}`);
  if (error instanceof Error)
    console.error(
      error.stack
        ?.split("\n")
        .filter((line) => line.includes("check-agenda.ts"))
        .slice(0, 2)
        .join("\n"),
    );
  process.exitCode = 1;
});
