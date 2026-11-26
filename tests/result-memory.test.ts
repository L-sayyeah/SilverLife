import { describe, expect, it } from "vitest";
import Type from "typebox";
import { resultMemoryFixture } from "./helpers/result-memory-fixture.ts";
import { toolResultReferences, readConversationToolResult } from "../src/memory/tool-results.ts";
import { workflowContextFromHistory, buildWorkflowStartContext } from "../src/memory/projection.ts";
import { WorkflowRunner } from "../src/workflow/runner.ts";
import type { AgentMessage } from "../src/agent/types.ts";
import { withConversationContext } from "../src/agent/memory-context.ts";

const toolTurn = (input: string, data: unknown, ok = true): AgentMessage[] => [
  { role: "user", content: input },
  {
    role: "assistant",
    content: null,
    toolCalls: [{ id: "reused-id", name: "weather", argumentsJson: "{}" }],
  },
  {
    role: "tool",
    toolCallId: "reused-id",
    name: "weather",
    content: JSON.stringify(ok ? { ok, data } : { ok, error: { code: "FAILED" } }),
  },
  { role: "assistant", content: "done" },
];

describe("current-session result memory", () => {
  it("indexes successful reads without copying their raw text, and scopes repeated call IDs to the real turn", () => {
    const first = toolTurn("first", { temperature: 21, debug: "RAW-SECRET" });
    const second = toolTurn("second", { temperature: 22 });
    const refs = toolResultReferences(
      [...first, ...second, ...toolTurn("failed", {}, false)],
      ["weather"],
    );
    expect(refs).toHaveLength(2);
    expect(refs[0]!.ref).not.toBe(refs[1]!.ref);
    expect(JSON.stringify(refs)).not.toContain("RAW-SECRET");
    expect(
      readConversationToolResult([...first, ...second], ["weather"], refs[0]!.ref),
    ).toMatchObject({ freshness: "historical_not_live", result: { data: { temperature: 22 } } });
    expect(() => readConversationToolResult(first, ["weather"], refs[0]!.ref)).toThrow(
      "UNAVAILABLE",
    );
    expect(toolResultReferences(first, ["different-authorized-tool"])).toEqual([]);
  });

  it("drops optional oversized references without invoking executable JSON or losing a valid profile", () => {
    expect(withConversationContext({ profile: "current" }, { title: "x".repeat(7000) })).toEqual({
      profile: "current",
    });
    let called = false;
    expect(() =>
      withConversationContext(undefined, {
        get name() {
          called = true;
          return "unsafe";
        },
      }),
    ).toThrow();
    expect(called).toBe(false);
  });

  it("rebuilds Workflow handoff from canonical messages, without tools or invisible intermediate answers", () => {
    const context = workflowContextFromHistory("s", "启动一周菜单", [
      ...toolTurn("我们2人，想吃清淡的", { debug: "RAW-SECRET" }).slice(0, -1),
      { role: "assistant", content: "INTERMEDIATE-HIDDEN" },
      { role: "assistant", content: "最终可见答复" },
    ]);
    expect(context.relevantConversation.map((m) => m.content)).toEqual([
      "我们2人，想吃清淡的",
      "最终可见答复",
    ]);
    expect(JSON.stringify(context)).not.toMatch(/RAW-SECRET|INTERMEDIATE-HIDDEN|toolCall/);
    expect(
      buildWorkflowStartContext("s", "new", [
        {
          eventId: "bad",
          input: "failed constraints",
          text: "bad",
          status: "failed",
          source: "agent",
        },
      ]).relevantConversation,
    ).toEqual([]);
  });

  it("refreshes profile references on every Workflow resume without putting them in checkpoints", async () => {
    const profiles: (string | undefined)[] = [];
    const runner = new WorkflowRunner(
      {
        id: "memory-probe",
        initialStep: "collect",
        stateSchema: Type.Object({ phase: Type.Number() }),
        outputSchema: Type.Object({ ok: Type.Boolean() }),
        createInitialState: () => ({ phase: 0 }),
        steps: [
          {
            id: "collect",
            async run({ state, services }) {
              await services.llm.generate({
                schema: Type.Object({ ok: Type.Boolean() }),
                messages: [
                  { role: "system", content: "Only return JSON." },
                  { role: "user", content: "{}" },
                ],
              });
              return state.phase < 2
                ? {
                    kind: "wait",
                    resumeAt: "collect",
                    prompt: "继续？",
                    state: { phase: state.phase + 1 },
                  }
                : { kind: "complete", output: { ok: true }, state: { ...state } };
            },
          },
        ],
      },
      {
        services: {
          provider: {
            async generate(messages) {
              const memory = messages.find((m) => m.role === "assistant");
              profiles.push(
                memory?.content
                  ? JSON.parse(memory.content.slice(memory.content.indexOf("\n") + 1)).profile
                  : undefined,
              );
              expect(messages[0]!.content).not.toContain("private-profile");
              return { type: "final", content: '{"ok":true}' };
            },
          },
        },
      },
    );
    let snapshot = await runner.run("start", {
      sessionId: "s",
      memoryContext: { profile: "private-profile-v1" },
    });
    expect(JSON.stringify(snapshot)).not.toContain("private-profile");
    snapshot = await runner.resumeById(snapshot.runId, snapshot.revision, "next", {
      sessionId: "s",
      memoryContext: { profile: "private-profile-v2" },
    });
    expect(JSON.stringify(snapshot)).not.toContain("private-profile");
    snapshot = await runner.resumeById(snapshot.runId, snapshot.revision, "next", {
      sessionId: "s",
      memoryContext: {},
    });
    expect(snapshot.status).toBe("completed");
    expect(profiles).toEqual(["private-profile-v1", "private-profile-v2", undefined]);
  });

  it("lets Agent read menu and nutrition results after a Workflow, and raw MCP weather without re-querying", async () => {
    const f = await resultMemoryFixture();
    try {
      const session = await f.app.createSession({ persistent: false });
      await f.chat(session.id, "我们2人，忌口花生，想吃清淡的");
      await f.chat(session.id, "启动一周菜单流程");
      const beforeMenuRead = f.remote.calls.length;
      await f.chat(session.id, "刚才那份菜单的购物清单具体有哪些");
      expect(f.remote.calls).toHaveLength(beforeMenuRead);
      await f.chat(session.id, "做一次营养比较");
      const beforeNutritionRead = f.remote.calls.length;
      await f.chat(session.id, "刚才营养比较的单位是什么");
      expect(f.remote.calls).toHaveLength(beforeNutritionRead);
      await f.chat(session.id, "查一下北京天气");
      const beforeWeatherRead = f.remote.calls.length;
      await f.chat(session.id, "刚查的天气里最高温度是多少");
      expect(f.remote.calls).toHaveLength(beforeWeatherRead);
      expect(f.reads).toHaveLength(3);
      expect(f.reads.at(-1)).toMatch(/^toolresult:/);
      const read = [...f.seen.at(-1)!]
        .reverse()
        .find((m) => m.role === "tool" && m.name === "readBusinessResult");
      expect(read?.content).toContain("historical_not_live");
      expect(read?.content).toContain("21");
      const other = await f.app.createSession({ persistent: false });
      await f.chat(other.id, `直接读取结果引用：${f.reads.at(-1)!}`);
      const denied = [...f.seen.at(-1)!]
        .reverse()
        .find((m) => m.role === "tool" && m.name === "readBusinessResult");
      expect(JSON.parse(denied!.content!)).toMatchObject({
        ok: false,
        error: { code: "CONVERSATION_RESULT_UNAVAILABLE" },
      });
      expect(f.remote.calls).toHaveLength(beforeWeatherRead);
      await f.chat(session.id, "现在再查一下北京天气");
      expect(f.remote.calls.filter((c) => c.name === "maps_weather")).toHaveLength(2);
    } finally {
      await f.app.close();
    }
  });
});
