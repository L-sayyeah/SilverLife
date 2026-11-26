import assert from "node:assert/strict";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { ChatApplication } from "../src/app/chat-application.ts";
import { createChatServer } from "../src/app/chat-server.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { mcpServiceWarnings } from "../src/app/startup-errors.ts";
import { imageDataUrl } from "../tests/helpers/image-fixture.ts";

async function browserPath() {
  const candidates = process.env.WEB_BROWSER_PATH
    ? [process.env.WEB_BROWSER_PATH]
    : process.platform === "win32"
      ? [
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
          "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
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

const root = fileURLToPath(new URL("..", import.meta.url));
let stage = "setup";
async function main() {
  // No .env, database, real MCP, Embedding or model calls. Exercise the actual
  // browser and application around deterministic service failures.
  let verifiedImages = 0;
  const factory = await prepareRuntimeFactory({
    offline: true,
    allowPartialMcp: true,
    demoReminders: false,
    mcpSetup: (registry, options) =>
      attachMcpToHarness({
        registry,
        allowPartial: options?.allowPartial,
        servers: ["amap", "howtocook"].map((id) => ({
          id,
          transport: { kind: "stdio", command: "synthetic", args: [] },
          tools: [{ remoteName: "echo", description: "Synthetic read tool", effect: "read" }],
        })),
        connector: async (config) => {
          if (config.id === "howtocook")
            throw new TypeError("synthetic failure", {
              cause: Object.assign(new Error("synthetic"), { code: "ETIMEDOUT" }),
            });
          return {
            listTools: async () => [
              {
                name: "echo",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                  required: ["text"],
                },
              },
            ],
            callTool: async () => ({
              isError: false,
              content: [{ type: "text", text: "synthetic healthy result" }],
            }),
            close: async () => {},
          };
        },
      }),
    provider: {
      async generate(messages, tools, options) {
        assert.ok(
          !tools.some((t) => ["searchRecipes", "findRecipes", "planMeals"].includes(t.name)),
        );
        const user = [...messages].reverse().find((m) => m.role === "user");
        if (user?.images?.length) {
          for (const image of user.images)
            assert.match(await options!.resolveImage!(image), /^data:image\/jpeg;base64,/u);
          verifiedImages++;
          return { type: "final", content: "合成图片已收到，图片链路正常。" };
        }
        return { type: "final", content: "聊天功能正常，这是合成验收回复。" };
      },
    },
  });
  const app = new ChatApplication({ factory: Promise.resolve(factory) });
  const web = createChatServer({
    app,
    publicDir: path.join(root, "web"),
    readiness: () => "ready",
    serviceWarnings: () => mcpServiceWarnings(factory.mcpReports),
  });
  let browser: Browser | undefined;
  try {
    stage = "browser launch";
    const base = await web.listen(0);
    browser = await chromium.launch({
      executablePath: await browserPath(),
      headless: true,
      args: ["--disable-background-networking", "--no-first-run"],
    });
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.name));
    stage = "degraded readiness";
    await page.goto(base + web.accessPath);
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
    assert.match(await page.locator("#service-warning").innerText(), /食谱查询暂不可用/u);
    assert.equal(await page.locator("#session-badge").innerText(), "临时聊天");
    stage = "chat with one MCP offline";
    await page.locator("#message-input").fill("你好");
    await page.locator("#send-button").click();
    await page.waitForFunction(
      () =>
        document.querySelector(".message.assistant")?.textContent?.includes("聊天功能正常") &&
        (document.querySelector("#stop-button") as HTMLElement).hidden,
    );
    stage = "image with one MCP offline";
    const [picker] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.locator("#add-image").click(),
    ]);
    await picker.setFiles({
      name: "synthetic.png",
      mimeType: "image/png",
      buffer: Buffer.from(imageDataUrl.split(",")[1]!, "base64"),
    });
    await page.locator(".image-draft").waitFor();
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
    await page.locator("#send-button").click();
    await page.locator(".message.assistant").filter({ hasText: "图片链路正常" }).waitFor();
    await page.waitForFunction(
      () => (document.querySelector("#stop-button") as HTMLElement).hidden,
    );
    assert.equal(verifiedImages, 1);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    const output = path.join(root, "logs", "startup-check");
    await mkdir(output, { recursive: true });
    await page.screenshot({ path: path.join(output, "partial-mcp-mobile.png"), fullPage: true });
    stage = "self-service registration form";
    const registration = await browser.newPage({ viewport: { width: 390, height: 844 } });
    registration.setDefaultTimeout(15000);
    registration.on("pageerror", (e) => errors.push(e.name));
    let registered: unknown;
    try {
      // Stub auth only. The real UI, static assets and startup cookie are served by the test app.
      await registration.route("**/api/auth/config", (route) =>
        route.fulfill({ json: { required: true, signup: true } }),
      );
      await registration.route("**/api/bootstrap", async (route) => {
        if (!registered) {
          await route.fulfill({ status: 401, json: { error: "UNAUTHORIZED" } });
          return;
        }
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...(await response.json()), loginName: "alice" } });
      });
      await registration.route("**/api/auth/signup", async (route) => {
        registered = route.request().postDataJSON();
        await route.fulfill({ status: 201, json: { ok: true } });
      });
      await registration.goto(base + web.accessPath);
      await registration.getByRole("button", { name: "注册账号", exact: true }).click();
      await registration.locator("#signup-name").fill("alice");
      await registration.locator("#signup-password").fill("synthetic-password");
      await registration.locator("#signup-password-confirm").fill("synthetic-mismatch");
      await registration.getByRole("button", { name: "注册并登录" }).click();
      assert.match(await registration.locator("#login-error").innerText(), /两次输入的密码不一致/u);
      assert.equal(registered, undefined);
      await registration.locator("#signup-password-confirm").fill("synthetic-password");
      await registration.getByRole("button", { name: "注册并登录" }).click();
      await registration.getByRole("img", { name: "当前账号 alice" }).waitFor();
      await registration.locator("#login-dialog").waitFor({ state: "hidden" });
      assert.deepEqual(registered, { name: "alice", password: "synthetic-password" });
    } finally {
      await registration.close();
    }
    stage = "database unavailable recovery";
    let storageAttempts = 0;
    const degraded = createChatServer({
      app: new ChatApplication({
        factory: Promise.resolve(factory),
        memory: async () => {
          storageAttempts++;
          throw new Error("synthetic database unavailable");
        },
      }),
      publicDir: path.join(root, "web"),
      readiness: () => "ready",
      serviceWarnings: () => mcpServiceWarnings(factory.mcpReports),
    });
    const recovery = await browser.newPage({
      viewport: { width: 390, height: 844 },
      reducedMotion: "reduce",
    });
    recovery.setDefaultTimeout(15000);
    recovery.on("pageerror", (e) => errors.push(e.name));
    try {
      const degradedUrl = await degraded.listen(0);
      await recovery.goto(degradedUrl + degraded.accessPath);
      await recovery.locator("#storage-recovery").waitFor({ state: "visible" });
      assert.equal(await recovery.locator("#send-button").isDisabled(), true);
      assert.equal(await recovery.locator("#add-image").isEnabled(), true);
      assert.equal(await recovery.locator("#session-list .session-item").count(), 0);
      await recovery.locator("#add-image").click();
      assert.equal(
        await recovery.locator("#temporary-chat").evaluate((el) => el === document.activeElement),
        true,
      );
      stage = "temporary session is the default";
      await recovery.locator("#toggle-sidebar").click();
      await recovery.locator("#new-chat").click();
      assert.equal(await recovery.locator("#save-session").isChecked(), false);
      await recovery.locator("#new-dialog [data-close-dialog]").click();
      stage = "explicit temporary image recovery";
      await recovery.locator("#temporary-chat").click();
      await recovery.waitForFunction(
        () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
      );
      assert.equal(await recovery.locator("#session-badge").innerText(), "临时聊天");
      const selected = await recovery.evaluate(() => localStorage.getItem("silverlife.session"));
      const [filePicker] = await Promise.all([
        recovery.waitForEvent("filechooser"),
        recovery.locator("#add-image").click(),
      ]);
      await filePicker.setFiles({
        name: "synthetic.png",
        mimeType: "image/png",
        buffer: Buffer.from(imageDataUrl.split(",")[1]!, "base64"),
      });
      await recovery.locator(".image-draft").waitFor();
      stage = "failed retry preserves image draft";
      await recovery.locator("#retry-storage").click();
      await recovery.waitForFunction(
        () => !(document.querySelector("#retry-storage") as HTMLButtonElement).disabled,
      );
      assert.ok(storageAttempts >= 2);
      assert.equal(
        await recovery.evaluate(() => localStorage.getItem("silverlife.session")),
        selected,
      );
      assert.equal(await recovery.locator(".image-draft").count(), 1);
      await recovery.locator("#send-button").click();
      await recovery.locator(".message.assistant").filter({ hasText: "图片链路正常" }).waitFor();
      await recovery.waitForFunction(
        () => (document.querySelector("#stop-button") as HTMLElement).hidden,
      );
      assert.equal(verifiedImages, 2);
      assert.ok(
        await recovery.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
      await recovery.screenshot({
        path: path.join(output, "storage-recovery-mobile.png"),
        fullPage: true,
        animations: "disabled",
      });
    } finally {
      await recovery.close();
      await degraded.close();
    }
    assert.deepEqual(errors, []);
    console.log(
      "[Startup check] PASS: failed MCP isolated; file picker, chat, images and registration form work; failed storage preserves temporary-chat recovery and drafts on mobile.",
    );
  } finally {
    await browser?.close();
    await web.close();
  }
}
await main().catch((error: unknown) => {
  console.error(`[Startup check] FAILED at: ${stage}`);
  // This checker uses only synthetic services and images.
  if (error instanceof Error) console.error(`${error.name}: ${error.message.slice(0, 800)}`);
  process.exitCode = 1;
});
