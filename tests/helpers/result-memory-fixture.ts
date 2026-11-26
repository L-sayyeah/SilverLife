import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ChatApplication, type ChatEvent } from "../../src/app/chat-application.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import { planningFixture } from "./planning-fixture.ts";
import { planningProvider } from "./planning-provider.ts";
import type { AgentMessage } from "../../src/agent/types.ts";
import type { ConversationRoutingContext } from "../../src/routing/types.ts";

export async function resultMemoryFixture(
  memory?: ConstructorParameters<typeof ChatApplication>[0]["memory"],
) {
  const remote = planningFixture({ includeWeather: true });
  const seen: AgentMessage[][] = [];
  const reads: string[] = [];
  const factory = prepareRuntimeFactory({
    offline: true,
    mcpSetup: remote.setup,
    provider: {
      async generate(messages, tools, options) {
        seen.push(structuredClone(messages));
        if (!tools.length) return planningProvider.generate(messages, tools, options);
        if (messages.at(-1)?.role === "tool")
          return { type: "final", content: "已读取合成测试结果。" };
        const input = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
        const tool = (name: string, args: unknown) => ({
          type: "tool_calls" as const,
          calls: [{ id: randomUUID(), name, argumentsJson: JSON.stringify(args) }],
        });
        if (input.startsWith("直接读取结果引用："))
          return tool("readBusinessResult", {
            resultId: input.slice("直接读取结果引用：".length),
            section: "detail",
          });
        if (input.includes("启动一周菜单"))
          return tool("startWorkflow", { workflowId: "meal-planning" });
        if (input.includes("营养比较") && !input.includes("刚才"))
          return tool("compareNutrition", { fdcIds: [101, 102], quantity: 100, unit: "g" });
        if (input.includes("北京天气") && !/刚才|刚查/u.test(input)) {
          const weather = tools.find((t) => t.name.includes("maps_weather"));
          assert.ok(weather);
          return tool(weather.name, { city: "北京" });
        }
        if (/刚才|刚查|这份/u.test(input)) {
          const slot = messages.find(
            (m) => m.role === "assistant" && m.content?.startsWith("以下是应用读取的记忆资料"),
          );
          const payload = slot?.content
            ? JSON.parse(slot.content.slice(slot.content.indexOf("\n") + 1))
            : {};
          const conversation: ConversationRoutingContext | undefined = payload.conversation
            ? JSON.parse(payload.conversation)
            : undefined;
          const ref = conversation?.results?.find((r) =>
            input.includes("菜单")
              ? r.kind === "menu"
              : input.includes("营养")
                ? r.kind === "nutrition"
                : r.toolName?.includes("weather"),
          );
          assert.ok(ref, "A real same-session result reference must be supplied");
          reads.push(ref.ref);
          return tool("readBusinessResult", { resultId: ref.ref, section: "detail" });
        }
        return { type: "final", content: "已了解这次的用餐条件。" };
      },
    },
  });
  const app = new ChatApplication({ factory, memory });
  const chat = async (session: string, input: string) => {
    const events: ChatEvent[] = [];
    await app.chat(session, { input, requestId: randomUUID() }, (e) => events.push(e));
    const done = events.find((e) => e.type === "done");
    assert.ok(done?.type === "done");
    assert.equal(done.status, "completed");
    return done;
  };
  return { app, chat, remote, seen, reads, factory };
}
