import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import type { AgentMessage } from "../../src/agent/types.ts";
import type { LLMProvider } from "../../src/llm/provider.ts";
import { recipeProvider } from "../helpers/recipe-provider.ts";
import { imageUpload, imageDataUrl } from "../helpers/image-fixture.ts";

loadProjectEnv();
const databaseOptions = readTestDatabaseOptions();
async function fixture(provider: LLMProvider) {
  const userId = `chat_test_${randomUUID()}`;
  const memory = await preparePersistentMemory(databaseOptions, userId);
  const factory = await prepareRuntimeFactory({ provider, offline: true });
  const record = await memory.sessions.create(memory.principal, "Synthetic chat runtime");
  return {
    memory,
    factory,
    record,
    async close() {
      try {
        await memory.db.query("DELETE FROM users WHERE id=$1", [userId]);
      } finally {
        await factory.close();
        await memory.close();
      }
    },
  };
}

test("Chat-PG: image bytes commit with M1, M2 retains references, restart/fallback restore and owner deletion/export work", async () => {
  const seen: AgentMessage[][] = [];
  const f = await fixture({
    async generate(messages, _tools, options) {
      seen.push(structuredClone(messages));
      const image = messages.flatMap((m) => (m.role === "user" ? (m.images ?? []) : []))[0];
      assert.ok(image);
      assert.equal(await options!.resolveImage!(image), imageDataUrl);
      return { type: "final", content: "synthetic vision reply" };
    },
  });
  const upload = imageUpload();
  try {
    const answer = (requestId: string, images?: (typeof upload)[]) =>
      f.memory
        .conversation(f.factory.createSession(f.record.id))
        .answer(
          f.memory.principal,
          f.record.id,
          requestId,
          requestId === "image" ? "synthetic picture" : "previous picture",
          { images },
        );
    assert.equal((await answer("image", [upload])).turn.status, "completed");
    const saved = await f.memory.contextStore.loadCurrent(f.memory.principal, f.record.id);
    assert.equal(saved!.messages[0]!.role, "user");
    assert.match(JSON.stringify(saved), new RegExp(upload.id));
    assert.doesNotMatch(JSON.stringify(saved), /base64/);
    assert.equal((await answer("restart")).turn.status, "completed");
    // Force the actual M1 fallback path, without using an in-process history cache.
    await f.memory.db.query("DELETE FROM agent_context_snapshots WHERE session_id=$1", [
      f.record.id,
    ]);
    assert.equal((await answer("fallback")).turn.status, "completed");
    assert.equal(seen.length, 3);
    const display = await f.memory.conversations.listMessages(f.memory.principal, f.record.id);
    assert.equal(display.items[0]!.images![0]!.id, upload.id);
    const another = await f.memory.sessions.create(f.memory.principal, "other synthetic session");
    assert.equal(
      await f.memory.conversations.getImage(f.memory.principal, another.id, upload.id),
      undefined,
    );
    await assert.rejects(
      f.memory.conversations.getImage({ userId: "other_synthetic_owner" }, f.record.id, upload.id),
      /SESSION_NOT_FOUND_OR_FORBIDDEN/,
    );
    assert.equal((await answer("image", [upload])).executed, false);
    await assert.rejects(
      answer("image", [{ ...upload, name: "changed.png" }]),
      /REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT/,
    );
    const exported = await f.memory.exporter.exportMyData(f.memory.principal);
    assert.equal(exported.images![0]!.dataUrl, imageDataUrl);
    await f.memory.sessions.delete(f.memory.principal, f.record.id);
    assert.equal(
      (await f.memory.db.query("SELECT 1 FROM conversation_images WHERE id=$1", [upload.id]))
        .rowCount,
      0,
    );
  } finally {
    await f.close();
  }
});

test("Chat-PG: fresh M3 profile reaches Runtime/ContextBuilder but not M2, forgetting is immediate after recovery", async () => {
  const seen: AgentMessage[][] = [];
  const f = await fixture({
    async generate(messages) {
      seen.push(structuredClone(messages));
      return { type: "final", content: "synthetic answer" };
    },
  });
  try {
    const fact = await f.memory.profiles.put(f.memory.principal, {
      category: "food",
      key: "taste",
      text: "synthetic private taste",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    await f.memory
      .conversation(f.factory.createSession(f.record.id))
      .answer(f.memory.principal, f.record.id, "first", "first input");
    assert.match(JSON.stringify(seen[0]), /synthetic private taste/);
    assert.match(JSON.stringify(seen[0]), /低信任/);
    const saved = await f.memory.contextStore.loadCurrent(f.memory.principal, f.record.id);
    assert.ok(saved);
    assert.doesNotMatch(JSON.stringify(saved), /synthetic private taste|应用读取的记忆资料/);
    await f.memory.profiles.forget(f.memory.principal, fact, fact.version);
    // Recreate the Session to exercise DB recovery rather than its in-process history.
    await f.memory
      .conversation(f.factory.createSession(f.record.id))
      .answer(f.memory.principal, f.record.id, "second", "second input");
    assert.doesNotMatch(JSON.stringify(seen[1]), /synthetic private taste/);
    assert.deepEqual(
      seen[1]!.filter((m) => m.role === "user").map((m) => m.content),
      ["first input", "second input"],
    );
  } finally {
    await f.close();
  }
});

test("Chat-PG: history recall is explicit, excludes the active session and stays outside persisted context", async () => {
  const seen: AgentMessage[][] = [];
  const f = await fixture({
    async generate(messages) {
      seen.push(structuredClone(messages));
      return { type: "final", content: "synthetic reply" };
    },
  });
  try {
    const old = await f.memory.sessions.create(f.memory.principal, "prior conversation");
    await f.memory.conversations.startTurn(f.memory.principal, old.id, {
      requestId: "seed",
      input: "gamma historical evidence",
    });
    await f.memory.conversations.finishTurn(f.memory.principal, old.id, {
      requestId: "seed",
      status: "completed",
      output: "old answer",
    });
    const session = f.factory.createSession(f.record.id);
    const conversation = f.memory.conversation(session);
    await conversation.answer(f.memory.principal, f.record.id, "without", "gamma question");
    assert.doesNotMatch(JSON.stringify(seen[0]), /historical evidence/);
    await conversation.answer(f.memory.principal, f.record.id, "with", "gamma recall", {
      recallHistory: true,
    });
    assert.match(JSON.stringify(seen[1]), /historical evidence/);
    assert.equal(
      seen[1]!.filter((m) => m.role === "user" && m.content === "gamma recall").length,
      1,
    );
    const stored = await f.memory.contextStore.loadCurrent(f.memory.principal, f.record.id);
    assert.doesNotMatch(JSON.stringify(stored), /historical evidence|应用读取的记忆资料/);
  } finally {
    await f.close();
  }
});

test("Chat-PG: Workflow questions and final answers commit through M1/M2 with exact visible reply binding", async () => {
  const recipe = recipeProvider();
  const f = await fixture({
    async generate(messages, tools, options) {
      if (!tools.length) return recipe.generate(messages, tools, options);
      if (messages.at(-1)?.role === "tool") return { type: "final", content: "已登记流程" };
      return {
        type: "tool_calls",
        calls: [
          {
            id: randomUUID(),
            name: "startWorkflow",
            argumentsJson: '{"workflowId":"recipe-recommendation"}',
          },
        ],
      };
    },
  });
  try {
    const conversation = f.memory.conversation(f.factory.createSession(f.record.id));
    const first = await conversation.answer(
      f.memory.principal,
      f.record.id,
      "question",
      "推荐晚餐",
    );
    assert.equal(first.turn.status, "completed");
    assert.match(first.turn.output!, /食材/);
    const second = await conversation.answer(
      f.memory.principal,
      f.record.id,
      "reply",
      "我有番茄和鸡蛋",
    );
    assert.equal(second.turn.status, "completed");
    assert.match(second.turn.output!, /番茄炒蛋/);
    const context = await f.memory.contextStore.loadCurrent(f.memory.principal, f.record.id);
    assert.equal(context?.messages.at(-1)?.content, second.turn.output);
    assert.deepEqual(
      (await f.memory.conversations.getCompletedHistory(f.memory.principal, f.record.id)).map(
        (m) => m.role,
      ),
      ["user", "assistant", "user", "assistant"],
    );
  } finally {
    await f.close();
  }
});

test("Chat-PG: cancellation through the real Session adapter retains the last committed snapshot", async () => {
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const f = await fixture({
    generate(messages, _tools, options) {
      if (messages.at(-1)?.content !== "wait")
        return Promise.resolve({ type: "final", content: "committed reply" });
      started();
      return new Promise((_resolve, reject) =>
        options!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), {
          once: true,
        }),
      );
    },
  });
  try {
    const conversation = f.memory.conversation(f.factory.createSession(f.record.id));
    await conversation.answer(f.memory.principal, f.record.id, "before", "input");
    const before = await f.memory.contextStore.loadCurrent(f.memory.principal, f.record.id);
    const controller = new AbortController();
    const pending = conversation.answer(f.memory.principal, f.record.id, "cancel", "wait", {
      signal: controller.signal,
    });
    await waiting;
    controller.abort();
    assert.equal((await pending).turn.status, "cancelled");
    assert.deepEqual(
      await f.memory.contextStore.loadCurrent(f.memory.principal, f.record.id),
      before,
    );
  } finally {
    await f.close();
  }
});
