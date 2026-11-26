import assert from "node:assert/strict";
import { access, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createChatServer } from "../src/app/chat-server.ts";
import { ChatApplication } from "../src/app/chat-application.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { planningFixture } from "../tests/helpers/planning-fixture.ts";
import { howtocookRecipe } from "../tests/helpers/howtocook-fixture.ts";
import { planningProvider } from "../tests/helpers/planning-provider.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const f = planningFixture({
  recipeForQuery: (query) => ({
    ...howtocookRecipe,
    id: `synthetic-${query}`,
    name: query + "的做法",
    steps: Array.from({ length: 9 }, (_, i) => ({
      step: i + 1,
      description:
        `合成步骤${i + 1}：` +
        (i === 0
          ? "长步骤说明，用于验证展开后可以读取完整内容".repeat(30)
          : "准备食材并按来源说明制作"),
    })),
  }),
  recipe: {
    ...howtocookRecipe,
    steps: Array.from({ length: 9 }, (_, i) => ({
      step: i + 1,
      description:
        `合成步骤${i + 1}：` +
        (i === 0
          ? "长步骤说明，用于验证展开后可以读取完整内容".repeat(30)
          : "准备食材并按来源说明制作"),
    })),
  },
  route: {
    route: {
      paths: [
        {
          distance: "1200",
          duration: "1000",
          steps: [
            {
              instruction: "从合成起点沿道路向东步行",
              distance: "300",
              polyline: "116.3,39.3;116.31,39.31",
            },
            {
              instruction: "在合成路口右转，到达目的地入口",
              distance: "900",
              polyline: "116.31,39.31;116.4,39.4",
            },
          ],
        },
        {
          distance: "2400",
          duration: "1800",
          steps: [{ instruction: "合成备选路线：沿公园外侧步行到达入口", distance: "2400" }],
        },
      ],
    },
  },
});
const app = new ChatApplication({
  factory: prepareRuntimeFactory({
    provider: {
      async generate(messages, ...args) {
        const last = messages.at(-1);
        if (last?.role === "user" && last.content.includes("制定一天的菜谱"))
          return {
            type: "tool_calls",
            calls: [
              {
                id: "synthetic-day-menu",
                name: "planMeals",
                argumentsJson: JSON.stringify({
                  period: "day",
                  dayMeals: { breakfast: ["小米粥"], lunch: ["清蒸南瓜"], dinner: ["米粥"] },
                }),
              },
            ],
          };
        if (last?.role === "user" && last.content === "长回复测试")
          return {
            type: "final",
            content:
              "合成长回复测试\n\n" +
              Array.from(
                { length: 12 },
                (_, i) => `${i + 1}. 合成段落${i + 1}：${"完整内容仅用于验证分层阅读".repeat(20)}`,
              ).join("\n\n") +
              "\n\n最终完整段",
          };
        if (last?.role === "user" && last.content === "排版测试")
          return {
            type: "final",
            content: [
              "### 合成阅读示例",
              "",
              "1\\. **先查看安全**，再选择出发时间。",
              "2\\. 点击[高德导航](https://uri.amap.com/navigation)，或查看 `路线卡`。",
              "",
              "| 早餐 | 午餐 | 晚餐 | 人数 | 忌口 | 备注 |",
              "| --- | --- | --- | --- | --- | --- |",
              "| 小米粥 | 蒸南瓜 | 蛋羹 | 1碗 | 未提供 | 合成数据 |",
              "",
              "> 以下是合成排版数据",
              "",
              "```text",
              "<script>这是代码文本</script>",
              "```",
              "<img src=x onerror=alert(1)>",
              "[不安全链接](javascript:alert(1))",
              "![外部图片](https://example.invalid/image.png)",
            ].join("\n"),
          };
        return planningProvider.generate(messages, ...args);
      },
    },
    offline: true,
    mcpSetup: f.setup,
    demoReminders: false,
  }),
});
const server = createChatServer({
  app,
  publicDir: path.join(root, "web"),
  demo: true,
  routeMapKey: "synthetic-map-test",
  mapFetch: async () =>
    new Response(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8ioAAAAASUVORK5CYII=",
        "base64",
      ),
      { headers: { "Content-Type": "image/png" } },
    ),
});
let executable = process.env.WEB_BROWSER_PATH;
if (!executable)
  for (const candidate of process.platform === "win32"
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
      /* next */
    }
  }
if (!executable) throw new Error("WEB_BROWSER_PATH_REQUIRED");
const browser = await chromium.launch({
  executablePath: executable,
  headless: true,
  args: ["--disable-background-networking", "--no-first-run"],
});
let stage = "setup";
try {
  const url = await server.listen(0);
  const page = await browser.newPage({
    viewport: { width: 1280, height: 960 },
    reducedMotion: "reduce",
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url + server.accessPath);
  await page.waitForFunction(
    () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
  );
  const send = async (input: string) => {
    await page.locator("#message-input").fill(input);
    await page.locator("#send-button").click();
    await page.waitForFunction(
      () => !(document.querySelector("#send-button") as HTMLButtonElement).disabled,
    );
  };
  const artifacts = path.join(root, "artifacts", "presentation");
  await mkdir(artifacts, { recursive: true });
  stage = "long recipes, nested steps and no repeated MCP calls";
  await send("查看真实菜谱");
  const recipe = page.locator('.business-card[data-kind="recipes"]').last();
  await recipe.waitFor();
  const before = f.calls.length;
  await recipe.locator("summary").first().click();
  await recipe.locator(".recipe-steps").first().waitFor();
  assert.equal(await recipe.locator(".recipe-steps").first().locator(":scope > li").count(), 3);
  await recipe.getByText("继续查看剩余6条", { exact: true }).click();
  await recipe.getByText("合成步骤9：准备食材并按来源说明制作", { exact: true }).waitFor();
  await recipe.getByText("展开完整内容", { exact: true }).click();
  await recipe.locator(".compact-content details .readable-prose").first().waitFor();
  assert.ok((await recipe.locator(".recipe-steps li").first().innerText()).length > 500);
  assert.equal(f.calls.length, before);
  await recipe.locator(".remaining-steps > summary").click();
  await recipe.locator(".compact-content details > summary").click();
  await recipe.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifacts, "recipe-desktop.png") });
  stage = "route timeline and map fallback";
  await send("查看步行路线");
  const route = page.locator('.business-card[data-kind="route"]').last();
  await route.waitFor();
  await route.locator("summary").first().click();
  await route.locator(".route-timeline").waitFor();
  assert.equal(await route.locator(".route-timeline > li").count(), 2);
  assert.match(await route.innerText(), /20分钟|17分钟/);
  const routeCalls = f.calls.length;
  stage = "route selection updates metrics and steps without another tool call";
  await route.getByRole("combobox", { name: "选择路线方案" }).selectOption("1");
  await route.getByText("合成备选路线：沿公园外侧步行到达入口", { exact: true }).waitFor();
  assert.match(await route.locator(".route-alternative .route-metrics").innerText(), /30分钟/);
  assert.equal(await route.getByText("从合成起点沿道路向东步行", { exact: true }).count(), 0);
  await route.getByRole("combobox", { name: "选择路线方案" }).selectOption("0");
  assert.equal(await route.locator(".route-timeline > li").count(), 2);
  assert.equal(f.calls.length, routeCalls);
  await page.route("**/api/maps/status", (r) => r.fulfill({ json: { available: false } }));
  await page.reload();
  const restoredRoute = page.locator('.business-card[data-kind="route"]').last();
  await restoredRoute.locator("summary").first().click();
  await restoredRoute.locator(".route-timeline").waitFor();
  assert.equal(await restoredRoute.locator(".route-map").isVisible(), false);
  assert.equal(await restoredRoute.locator(".route-map img").count(), 0);
  assert.equal(f.calls.length, routeCalls);
  assert.equal(
    await route.evaluate((e) => {
      const steps = e.querySelector(".route-timeline")!,
        map = e.querySelector(".route-map")!;
      return Boolean(steps.compareDocumentPosition(map) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
    true,
  );
  const link = route.getByRole("link", { name: "在高德地图查看" });
  assert.equal(new URL((await link.getAttribute("href"))!).origin, "https://uri.amap.com");
  await route.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifacts, "route-desktop.png") });
  await page.unroute("**/api/maps/status");
  await page.reload();
  await route.locator("summary").first().click();
  await route.getByRole("button", { name: "加载路线地图", exact: true }).click();
  await route.locator(".route-map img").waitFor();
  assert.equal(
    await route.locator(".route-map img").evaluate((e) => (e as HTMLImageElement).naturalWidth > 0),
    true,
  );
  assert.equal(f.calls.length, routeCalls);
  stage = "safe rendering and folded assistant replies";
  await page.evaluate(() => {
    const ui = (
      window as unknown as { SilverLifePresentation: { prose: (text: string) => HTMLElement } }
    ).SilverLifePresentation;
    const test = ui.prose("<img src=x onerror=alert(1)>\n\n<script>alert(1)</script>");
    test.id = "unsafe-test";
    document.body.append(test);
  });
  assert.equal(await page.locator("#unsafe-test img, #unsafe-test script").count(), 0);
  await page.locator("#unsafe-test").evaluate((e) => e.remove());
  await send("长回复测试");
  const longReply = page.locator(".message.assistant").last();
  await longReply.locator(".reply-continuation").waitFor();
  assert.equal(await longReply.locator(".reply-continuation .readable-prose").count(), 0);
  assert.equal(await longReply.getByText("最终完整段", { exact: true }).isVisible(), false);
  await longReply.getByText("展开完整回复", { exact: true }).click();
  await longReply.getByText("最终完整段", { exact: true }).waitFor({ state: "visible" });
  stage = "shared rich text renderer: lists, links, code, table and inert HTML";
  await send("排版测试");
  const formatted = page.locator(".message.assistant").filter({
    has: page.getByRole("heading", { name: "合成阅读示例", exact: true }),
  });
  assert.equal(await formatted.locator("ol > li").count(), 2);
  assert.equal(await formatted.locator(".table-scroll th").count(), 6);
  assert.equal(await formatted.locator(".table-scroll td").count(), 6);
  assert.equal(await formatted.locator("pre code").innerText(), "<script>这是代码文本</script>");
  assert.equal(await formatted.locator("img, script").count(), 0);
  assert.equal(await formatted.locator("a").count(), 1);
  assert.equal(await formatted.getByRole("link").getAttribute("rel"), "noopener noreferrer");
  stage = "reported one day menu stays a single card with preserved preferences";
  const recipeCount = await page.locator('.business-card[data-kind="recipes"]').count();
  const dayCalls = f.calls.length;
  await send("给我制定一天的菜谱，我牙口不好，想吃清淡的");
  const menu = page.locator('.business-card[data-kind="menu"]').last();
  await menu.waitFor();
  assert.equal(await page.locator('.business-card[data-kind="recipes"]').count(), recipeCount);
  assert.equal(f.calls.length - dayCalls, 3);
  assert.match(await menu.innerText(), /一日三餐/);
  assert.match(await menu.innerText(), /软烂易咀嚼、清淡/);
  await menu.locator("summary").first().click();
  for (const name of ["早餐", "午餐", "晚餐"])
    await menu.getByRole("heading", { name, exact: true }).waitFor();
  assert.equal(await menu.locator(".menu-recipe").count(), 3);
  assert.equal(await menu.locator(".recipe-panel").count(), 0);
  const menuCalls = f.calls.length;
  await menu.locator(".menu-recipe > summary").first().click();
  await menu.locator(".recipe-steps").first().waitFor();
  assert.equal(await menu.locator(".recipe-panel").count(), 1);
  await menu.locator(".menu-recipe > summary").first().click();
  assert.equal(f.calls.length, menuCalls);
  await menu.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifacts, "day-menu-desktop.png") });
  stage = "mobile cards and no horizontal overflow";
  await page.setViewportSize({ width: 390, height: 844 });
  await menu.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifacts, "day-menu-mobile.png") });
  await formatted.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifacts, "text-mobile.png") });
  const table = formatted.locator(".table-scroll");
  assert.equal(await table.evaluate((e) => e.scrollWidth > e.clientWidth), true);
  assert.equal(await formatted.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), true);
  await recipe.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifacts, "recipe-mobile.png") });
  await route.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await page.screenshot({ path: path.join(artifacts, "route-mobile.png") });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
  );
  assert.equal(await route.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), true);
  const bounds = await route.locator(".business-card-actions").boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390);
  assert.deepEqual(errors, []);
  console.log(
    "[Presentation] PASS: lazy meal/recipe/reply details, selected route steps and metrics, steps before opt-in maps, shared safe rich text, scrollable tables, mobile action layout and no repeated tools. Synthetic fixtures only.",
  );
} catch (error) {
  console.error(
    `[Presentation] FAILED at ${stage}: ${error instanceof Error ? error.message : "unknown"}`,
  );
  process.exitCode = 1;
} finally {
  await browser.close();
  await server.close();
}
