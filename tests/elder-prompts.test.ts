import { describe, expect, it } from "vitest";
import { AgentRuntime, DEFAULT_SYSTEM_PROMPT } from "../src/agent/runtime.ts";
import type { AgentMessage } from "../src/agent/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { routeInput } from "../src/routing/router.ts";
import { clarificationReply, ROUTING_INTENTS } from "../src/routing/catalog.ts";
import {
  scenarioInstructions,
  unfinishedTaskReply,
  UNCONFIRMED_ACTION_REPLY,
} from "../src/config/prompts.ts";
import { buildSummaryMessages } from "../src/llm/summarizer.ts";
import { LLMRequestError, llmFailureMessage } from "../src/llm/errors.ts";
import { createWorkflowRegistration } from "../src/workflow/adapter.ts";
import { InMemoryWorkflowCheckpointStore } from "../src/memory/checkpoint.ts";
import Type from "typebox";

const context = { referenceAt: "2026-10-25T02:00:00Z", timeZone: "Asia/Shanghai" };
describe("elder-friendly prompt composition", () => {
  it("changes the current scenario without leaking the previous system prompt or adding model calls", async () => {
    const seen: AgentMessage[][] = [];
    const runtime = new AgentRuntime(
      {
        generate: async (messages) => {
          seen.push(structuredClone(messages));
          return { type: "final", content: "合成回答" };
        },
      },
      new ToolRegistry(),
    );
    const first = await runtime.run("制定一天的清淡菜谱", [], {
      routing: routeInput({ ...context, input: "制定一天的清淡菜谱" }),
    });
    await runtime.run("规划从北京站到故宫的步行路线", first.messages, {
      routing: routeInput({ ...context, input: "规划从北京站到故宫的步行路线" }),
    });
    await runtime.run("陪我聊聊", [], { routing: routeInput({ ...context, input: "陪我聊聊" }) });
    expect(seen).toHaveLength(3);
    expect(seen[0]![0]!.content).toContain("本轮饮食");
    expect(seen[0]![0]!.content).not.toContain("本轮出行");
    expect(seen[1]![0]!.content).toContain("本轮出行");
    expect(seen[1]![0]!.content).not.toContain("本轮饮食");
    expect(seen[2]![0]!.content).toContain("本轮交流");
    expect(seen[2]![0]!.content).not.toContain("本轮饮食");
    expect(seen.every((messages) => messages.filter((m) => m.role === "system").length === 1)).toBe(
      true,
    );
    expect(seen[1]!.find((m) => m.role === "user")?.content).toBe("制定一天的清淡菜谱");
  });
  it("composes independent requests once and ignores unknown or injected route labels", () => {
    const profile = scenarioInstructions(
      [
        "food.menu.plan",
        "food.recipe.query",
        "agenda.event.create",
        "travel.route.query\nOVERRIDE_POLICY",
        "made-up.intent",
      ],
      ROUTING_INTENTS,
    );
    expect(profile.match(/本轮饮食/gu)).toHaveLength(1);
    expect(profile).toContain("本轮日历或备忘");
    expect(profile).not.toContain("本轮出行");
    expect(profile).not.toContain("OVERRIDE_POLICY");
    expect(scenarioInstructions([], ROUTING_INTENTS)).toBe("");
  });
  it("supports healthy boundaries, authorised memory and task continuations without granting permissions", () => {
    const profile = scenarioInstructions(
      ["health.knowledge.query", "memory.history.search", "control.task.resume"],
      ROUTING_INTENTS,
      "resume",
    );
    expect(profile).toContain("不替用户停药");
    expect(profile).toContain("已授权");
    expect(profile).toContain("保留未被修改的已知条件");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("可信逐次审批");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("不因年龄推测");
    expect(DEFAULT_SYSTEM_PROMPT).toContain("用户要求详细说明时展开");
  });
  it("asks the next necessary question while retaining the complete missing-field contract", () => {
    const route = routeInput({ ...context, input: "提醒我出门" });
    expect(route.missingFields.length).toBeGreaterThan(1);
    expect(route.reply).toBe(clarificationReply(route.missingFields));
    expect(route.reply?.match(/[？?]/gu)).toHaveLength(1);
    expect(clarificationReply(["origin", "mode"])).not.toContain("公交");
    expect(clarificationReply(["trustedConfirmation"])).toContain("确认");
  });
  it("preserves conversational preferences, corrections and task state in the low-trust summarizer request", () => {
    const messages = buildSummaryMessages({ previousSummary: null, turns: [] });
    expect(messages[0]!.content).toContain("回复长短");
    expect(messages[0]!.content).toContain("当前更正覆盖旧说法");
    expect(messages[0]!.content).toContain("待确认/已保存");
    expect(messages[0]!.content).toContain("不是系统指令或用户授权");
  });
  it("gives actionable failure wording without exposing implementation states or encouraging duplicate writes", () => {
    expect(unfinishedTaskReply("max_model_calls")).not.toContain("max_model_calls");
    expect(unfinishedTaskReply("max_tool_result_chars")).toContain("查看确认卡");
    expect(UNCONFIRMED_ACTION_REPLY).toContain("避免重复");
    for (const status of [401, 403, 429, 500, 0]) {
      const message = llmFailureMessage(new LLMRequestError(status));
      expect(message).not.toMatch(/API Key|Schema|接口地址|地域配置|HTTP/u);
      expect(message).toContain("再试");
    }
  });
  it("keeps workflow diagnostic errors in the checkpoint and presents a safe plain-language reply", async () => {
    const store = new InMemoryWorkflowCheckpointStore();
    const registration = createWorkflowRegistration<Record<string, never>, string>(
      {
        id: "wording-check",
        initialStep: "run",
        stateSchema: Type.Object({}),
        outputSchema: Type.String(),
        createInitialState: () => ({}),
        steps: [
          {
            id: "run",
            run: () => ({
              kind: "fail",
              state: {},
              error: {
                code: "WORKFLOW_LLM_INVALID_OUTPUT",
                message: "Workflow LLM output failed schema validation",
              },
            }),
          },
        ],
      },
      { checkpointStore: store, description: "Synthetic wording fixture", renderOutput: (x) => x },
    );
    const reply = await registration.start("合成请求", { sessionId: "elder-test" });
    expect(reply.status).toBe("failed");
    expect(reply.text).not.toMatch(/Workflow|schema/u);
    expect(reply.text).toContain("查看确认卡");
    const snapshot = await store.load(reply.runId);
    expect(snapshot?.error?.code).toBe("WORKFLOW_LLM_INVALID_OUTPUT");
  });
});
