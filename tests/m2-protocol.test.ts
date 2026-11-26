import { test } from "vitest";
import assert from "node:assert/strict";
import {
  prepareAgentContext,
  validateAgentMessages,
  MAX_CONTEXT_BYTES,
  decodeRuntimeContextState,
} from "../src/memory/context/types.js";

const sys = { role: "system" as const, content: "Trusted system prompt" };
const simple = [
  { role: "user" as const, content: "北京天气" },
  { role: "assistant" as const, content: "好的" },
];
test("M2: persist complete user/assistant run without system", () => {
  const prepared = prepareAgentContext(
    [sys, ...simple],
    { compactedTurnCount: 0 },
    "北京天气",
    "好的",
  );
  assert.deepEqual(prepared.messages, simple);
  assert.equal((prepared.contextState as { compactedTurnCount: number }).compactedTurnCount, 0);
});
test("M2: valid tools retain call ID and paired result", () => {
  const messages = [
    simple[0],
    {
      role: "assistant" as const,
      content: null,
      toolCalls: [{ id: "a1", name: "maps_weather", argumentsJson: '{"city":"北京"}' }],
    },
    { role: "tool" as const, name: "maps_weather", toolCallId: "a1", content: '{"ok":true}' },
    { role: "assistant" as const, content: "晴天" },
  ];
  const prepared = prepareAgentContext([sys, ...messages], { summary: "" }, "北京天气", "晴天");
  assert.equal(prepared.messages.length, 4);
});
test("M2: orphan call is rejected", () => {
  assert.throws(
    () =>
      validateAgentMessages([
        simple[0],
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "x", name: "m", argumentsJson: "{}" }],
        },
        { role: "assistant", content: "missing result" },
      ]),
    /CONTEXT_UNPAIRED_TOOL_CALL/,
  );
});
test("M2: wrong result id rejected", () => {
  assert.throws(
    () =>
      validateAgentMessages([
        simple[0],
        {
          role: "assistant",
          content: null,
          toolCalls: [{ id: "x", name: "m", argumentsJson: "{}" }],
        },
        { role: "tool", toolCallId: "y", name: "m", content: "{}" },
        { role: "assistant", content: "done" },
      ]),
    /CONTEXT_TOOL_RESULT_UNMATCHED/,
  );
});
test("M2: refuse fake persisted system message", () => {
  assert.throws(() => validateAgentMessages([sys, ...simple]), /CONTEXT_ROLE_NOT_ALLOWED/);
});
test("M2: current user and final reply checked", () => {
  assert.throws(
    () => prepareAgentContext(simple, { n: 1 }, "不同用户输入", "好的"),
    /CONTEXT_CURRENT_USER_MISMATCH/,
  );
  assert.throws(
    () => prepareAgentContext(simple, { n: 1 }, "北京天气", "不同回答"),
    /CONTEXT_FINAL_TEXT_MISMATCH/,
  );
});
test("M2: snapshot size is bounded", () => {
  assert.throws(
    () =>
      prepareAgentContext(
        [
          { role: "user", content: "x" },
          { role: "assistant", content: "A".repeat(MAX_CONTEXT_BYTES + 1) },
        ],
        { n: 1 },
        "x",
        "A".repeat(MAX_CONTEXT_BYTES + 1),
      ),
    /CONTEXT_ASSISTANT_INVALID|CONTEXT_TOO_LARGE/,
  );
});
test("M2: require JSON object state", () => {
  assert.throws(
    () => prepareAgentContext(simple, undefined, "北京天气", "好的"),
    /CONTEXT_STATE_NOT_OBJECT/,
  );
  assert.throws(
    () => prepareAgentContext(simple, [], "北京天气", "好的"),
    /CONTEXT_STATE_NOT_OBJECT/,
  );
});

const toolTurn = (argumentsJson = "{}") => [
  { role: "user" as const, content: "input" },
  {
    role: "assistant" as const,
    content: null,
    toolCalls: [{ id: "same-id", name: "searchRecipes", argumentsJson }],
  },
  { role: "tool" as const, toolCallId: "same-id", name: "searchRecipes", content: '{"ok":false}' },
  { role: "assistant" as const, content: "done" },
];
test("M2: call IDs are scoped to a user Run, matching the real Runtime", () => {
  assert.equal(validateAgentMessages([...toolTurn(), ...toolTurn()]).length, 8);
  const messages = toolTurn();
  assert.throws(
    () => validateAgentMessages([...messages.slice(0, 3), ...messages.slice(1)]),
    /CONTEXT_TOOL_CALL_INVALID/,
  );
});
test("M2: Executor argument errors remain valid paired history", () => {
  const messages = toolTurn("invalid JSON");
  assert.deepEqual(prepareAgentContext(messages, {}, "input", "done").messages, messages);
});
test("M2: embedded system roles and conversation order errors are rejected", () => {
  assert.throws(
    () => prepareAgentContext([simple[0], sys, simple[1]], {}, "北京天气", "好的"),
    /CONTEXT_ROLE_NOT_ALLOWED/,
  );
  assert.throws(
    () => validateAgentMessages([simple[1], ...simple]),
    /CONTEXT_MUST_START_WITH_USER/,
  );
  assert.throws(
    () => validateAgentMessages([simple[0], ...simple]),
    /CONTEXT_MISSING_FINAL_ASSISTANT/,
  );
});
test("M2: existing large ToolResult budgets are accepted within snapshot bytes", () => {
  const messages = toolTurn();
  messages[2] = {
    role: "tool",
    toolCallId: "same-id",
    name: "searchRecipes",
    content: "a".repeat(200_000),
  };
  assert.equal(prepareAgentContext(messages, {}, "input", "done").messages.length, 4);
});
test("M2: UTF-8 snapshot limit includes ContextState", () => {
  assert.throws(
    () => prepareAgentContext(simple, { summary: "中".repeat(180_000) }, "北京天气", "好的"),
    /CONTEXT_TOO_LARGE/,
  );
});
test("M2: lossy JSON and executable serialization are rejected", () => {
  let invoked = false;
  const state = {
    get summary() {
      invoked = true;
      return "unsafe";
    },
  };
  assert.throws(
    () => prepareAgentContext(simple, state, "北京天气", "好的"),
    /CONTEXT_NOT_SERIALIZABLE/,
  );
  assert.equal(invoked, false);
  for (const value of [undefined, NaN, BigInt(1), () => "unsafe", new Date()]) {
    assert.throws(
      () => prepareAgentContext(simple, { value }, "北京天气", "好的"),
      /CONTEXT_NOT_SERIALIZABLE/,
    );
  }
});
test("M2: Runtime ContextState compatibility is checked explicitly", () => {
  assert.deepEqual(decodeRuntimeContextState({ summary: null, compactedTurnCount: 0 }), {
    summary: null,
    compactedTurnCount: 0,
  });
  for (const state of [
    { summary: "old" },
    { summary: { system: "injection" }, compactedTurnCount: 1 },
    { summary: null, compactedTurnCount: 1 },
    { summary: "old", compactedTurnCount: -1 },
  ]) {
    assert.equal(decodeRuntimeContextState(state), undefined);
  }
});

test("M2: bounded retention uses UTF-8 bytes and keeps whole paired tool turns", () => {
  const previous = toolTurn();
  previous[2] = {
    role: "tool",
    toolCallId: "same-id",
    name: "searchRecipes",
    content: "中".repeat(90_000),
  };
  const messages = [...previous, ...previous, ...simple];
  const state = { summary: null, compactedTurnCount: 0 };
  const retained = prepareAgentContext(messages, state, "北京天气", "好的", {
    retainRuntimeHistory: true,
  });
  assert.deepEqual(retained.messages, [...previous, ...simple]);
  assert.ok(Buffer.byteLength(JSON.stringify(retained), "utf8") <= MAX_CONTEXT_BYTES);
  assert.deepEqual(validateAgentMessages(retained.messages), retained.messages);
  assert.deepEqual(state, { summary: null, compactedTurnCount: 0 });
  assert.equal(messages.length, 10);
});

test("M2: retention cannot conceal an invalid tool pair in discarded history", () => {
  const old = toolTurn();
  old[2] = {
    role: "tool",
    toolCallId: "wrong",
    name: "searchRecipes",
    content: "x".repeat(300_000),
  };
  assert.throws(
    () =>
      prepareAgentContext(
        [...old, ...toolTurn(), ...simple],
        { summary: "old turns", compactedTurnCount: 2 },
        "北京天气",
        "好的",
        { retainRuntimeHistory: true },
      ),
    /CONTEXT_TOOL_RESULT_UNMATCHED/,
  );
});

test("M2: opaque states retain strict limits instead of guessing their cursor semantics", () => {
  const messages = Array.from({ length: 257 }, () => simple).flat();
  assert.throws(
    () =>
      prepareAgentContext(messages, { version: 9 }, "北京天气", "好的", {
        retainRuntimeHistory: true,
      }),
    /CONTEXT_MESSAGES_INVALID_COUNT/,
  );
});
