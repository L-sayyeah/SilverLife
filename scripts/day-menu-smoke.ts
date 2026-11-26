import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { ChatApplication, type ChatEvent } from "../src/app/chat-application.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { createHowToCookMcpConfig } from "../src/mcp/howtocook.ts";

// Real configured LLM + existing HowToCook. Temporary session, no PostgreSQL writes.
loadProjectEnv();
let stage = "setup";
const started = Date.now();
const app = new ChatApplication({
  factory: prepareRuntimeFactory({
    offline: true,
    semanticRouting: true,
    demoReminders: false,
    mcpSetup: (registry) => attachMcpToHarness({ registry, servers: [createHowToCookMcpConfig()] }),
  }),
});
try {
  const s = await app.createSession({ persistent: false });
  const events: ChatEvent[] = [];
  stage = "real model and bounded recipe reads";
  await app.chat(
    s.id,
    { input: "给我制定一天的菜谱，我牙口不好，想吃清淡的", requestId: randomUUID() },
    (e) => events.push(e),
    AbortSignal.timeout(120_000),
  );
  const done = events.find((e) => e.type === "done");
  assert.equal(done?.status, "completed");
  stage = "one complete day menu, no recipe-card flood";
  const results = await app.businessResults(s.id);
  console.log(
    `[Day menu] Metadata: ${JSON.stringify({ status: done?.status, cards: results.items.length, kinds: results.items.map((r) => r.kind), modelCalls: done?.metrics?.modelCalls, toolCalls: done?.metrics?.toolCalls, mcpAttempts: done?.metrics?.mcpAttempts })}`,
  );
  for (const item of results.items) {
    const detail = await app.businessResult(s.id, item.id);
    if (detail.data.kind === "menu")
      console.log(
        `[Day menu] Meal metadata: ${JSON.stringify({ period: detail.data.period, meals: detail.data.days.map((d) => d.meals.map((m) => ({ meal: m.meal, recipes: m.recipes.map((r) => r.name) }))), unavailable: detail.data.unavailableRecipes })}`,
      );
  }
  assert.equal(results.items.length, 1);
  const r = await app.businessResult(s.id, results.items[0]!.id);
  assert.equal(r.data.kind, "menu");
  if (r.data.kind !== "menu") throw new Error("DAY_MENU_MISSING");
  assert.equal(r.data.period, "day");
  assert.equal(r.data.days.length, 1);
  assert.equal(r.data.days[0]!.meals.length, 3);
  assert.equal(
    r.data.days[0]!.meals.every((m) => m.recipes.length > 0),
    true,
  );
  assert.deepEqual(r.data.constraints.preferences, ["软烂易咀嚼", "清淡"]);
  assert.ok((done?.metrics?.mcpAttempts ?? 0) <= 6);
  assert.equal(done?.metrics?.duplicateMcpCalls, 0);
  console.log(
    `[Day menu] PASS: ${JSON.stringify({ cards: 1, days: 1, meals: 3, modelCalls: done?.metrics?.modelCalls, toolCalls: done?.metrics?.toolCalls, mcpAttempts: done?.metrics?.mcpAttempts, elapsedMs: Date.now() - started })}`,
  );
} catch {
  console.error(
    `[Day menu] Failed at: ${stage}. No credentials, private endpoint or response bodies logged.`,
  );
  process.exitCode = 1;
} finally {
  await app.close().catch(() => {});
  // One-shot, read-only smoke: close the app, then release lingering SDK HTTP/SSE handles.
  process.exit(process.exitCode ? Number(process.exitCode) : 0);
}
