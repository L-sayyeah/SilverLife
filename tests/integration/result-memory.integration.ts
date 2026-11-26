import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { resultMemoryFixture } from "../helpers/result-memory-fixture.ts";

loadProjectEnv();
const config = readTestDatabaseOptions();

test("Workflow restores earlier conditions and Agent reads persisted business/MCP results after restart", async () => {
  const owner = `result_memory_${randomUUID()}`;
  async function open() {
    const memory = await preparePersistentMemory(config, owner);
    return { memory, ...(await resultMemoryFixture(async () => memory)) };
  }
  let current = await open();
  try {
    const profile = await current.memory.profiles.put(current.memory.principal, {
      category: "communication",
      key: "style",
      text: "synthetic-profile-for-workflow",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const session = await current.app.createSession({ persistent: true, consent: true });
    await current.chat(session.id, "我们2人，忌口花生，想吃清淡的");
    await current.app.close();
    current = await open();
    await current.chat(session.id, "启动一周菜单流程");
    const results = await current.app.businessResults(session.id);
    const menu = results.items.find((r) => r.kind === "menu");
    assert.ok(menu);
    const detail = await current.app.businessResult(session.id, menu.id);
    assert.ok(detail.data.kind === "menu");
    assert.equal(detail.data.constraints.peopleCount, 2);
    assert.ok(detail.data.constraints.allergies.includes("花生"));
    const node = current.seen.find((messages) => messages[0]?.content?.includes("提取用餐人数"));
    assert.ok(node);
    assert.match(JSON.stringify(node), /synthetic-profile-for-workflow/);
    const snapshot = await current.memory.contextStore.loadCurrent(
      current.memory.principal,
      session.id,
    );
    assert.ok(snapshot);
    assert.doesNotMatch(
      JSON.stringify(snapshot),
      /synthetic-profile-for-workflow|应用读取的记忆资料/,
    );
    const checkpoints = await current.memory.db.query<{ snapshot: unknown }>(
      "SELECT snapshot FROM workflow_checkpoints WHERE user_id=$1 AND session_id=$2",
      [owner, session.id],
    );
    assert.doesNotMatch(JSON.stringify(checkpoints.rows), /synthetic-profile-for-workflow/);
    await current.memory.profiles.forget(current.memory.principal, profile, profile.version);
    // Invalidate M2 with a legacy visible-only write. The durable result catalog must still work.
    await current.memory.conversations.startTurn(current.memory.principal, session.id, {
      requestId: "legacy",
      input: "合成恢复标记",
    });
    await current.memory.conversations.finishTurn(current.memory.principal, session.id, {
      requestId: "legacy",
      status: "completed",
      output: "合成标记已完成",
    });
    await current.app.close();
    current = await open();
    await current.chat(session.id, "刚才那份菜单的购物清单具体有哪些");
    assert.equal(current.remote.calls.length, 0);
    assert.equal(current.reads[0], menu.id);
    await current.chat(session.id, "查一下北京天气");
    await current.app.close();
    current = await open();
    await current.chat(session.id, "刚查的天气里最高温度是多少");
    assert.equal(current.remote.calls.length, 0);
    assert.match(current.reads[0]!, /^toolresult:/);
    assert.doesNotMatch(JSON.stringify(current.seen), /synthetic-profile-for-workflow/);
    const last = current.seen
      .at(-1)!
      .filter((m) => m.role === "tool" && m.name === "readBusinessResult")
      .at(-1);
    assert.match(last?.content ?? "", /historical_not_live/);
    assert.match(last?.content ?? "", /21/);
  } finally {
    try {
      await current.memory.db.query("DELETE FROM users WHERE id=$1", [owner]);
    } finally {
      await current.app.close();
    }
  }
});
