import { randomUUID } from "node:crypto";
import type { LLMProvider } from "../../src/llm/provider.ts";
import type { AgentMessage } from "../../src/agent/types.ts";
import { planningProvider } from "./planning-provider.ts";
import { healthProvider } from "./health-provider.ts";
const data = (messages: AgentMessage[], names: string[]) => {
  const m = [...messages].reverse().find((m) => m.role === "tool" && names.includes(m.name));
  return m?.role === "tool" ? JSON.parse(m.content).data : undefined;
};
/** Synthetic planner only; the actual Runtime, Policy, confirmation, MCP projection and stores run. */
export const coreProvider: LLMProvider = {
  async generate(messages, tools, options) {
    if (!tools.length) return planningProvider.generate(messages, tools, options);
    const input = [...messages].reverse().find((m) => m.role === "user")?.content ?? "",
      last = messages.at(-1);
    const tool = (name: string, args: unknown) => ({
      type: "tool_calls" as const,
      calls: [{ id: randomUUID(), name, argumentsJson: JSON.stringify(args) }],
    });
    if (last?.role === "tool") {
      if (last.name === "listPreferences" && /修改偏好|忘记偏好/u.test(input)) {
        const item = data(messages, ["listPreferences"])?.items[0];
        if (item)
          return tool(input.includes("忘记") ? "deletePreference" : "updatePreference", {
            id: item.id,
            expectedVersion: item.version,
            ...(!input.includes("忘记") ? { text: "不吃芹菜" } : {}),
          });
      }
      return {
        type: "final",
        content: "合成测试回复：请查看本条消息中的结果或确认卡，确认后才保存。",
      };
    }
    if (input.includes("等待我来停止"))
      return new Promise<never>((_resolve, reject) =>
        options?.signal?.addEventListener(
          "abort",
          () => reject(new Error("synthetic cancellation")),
          { once: true },
        ),
      );
    if (input.includes("注入模拟"))
      return tool("searchConversationHistory", { query: "合成旧话题" });
    if (input.includes("记住"))
      return tool("createPreference", {
        category: "food",
        key: "avoid_coriander",
        text: "不吃香菜",
      });
    if (/修改偏好|忘记偏好/u.test(input)) return tool("listPreferences", {});
    if (input.includes("我们上次聊了什么")) return tool("getRecentTopics", {});
    if (input.includes("查找以前") || input.includes("火星水稻"))
      return tool("searchConversationHistory", {
        query: input.includes("火星水稻") ? "火星水稻" : "合成旧话题",
      });
    if (input.includes("安排出游"))
      return tool("planRoute", {
        origin: "起点",
        destination: "终点",
        city: "北京",
        mode: "walking",
        dateExpression: "明天",
        time: "上午9点",
      });
    if (input.includes("菜单换菜")) {
      const menu = data(messages, ["replaceMeal", "planMeals"]);
      return tool("replaceMeal", {
        resultId: menu?.resultId,
        day: menu?.days[0].day,
        meal: "dinner",
        recipeQuery: "西红柿炒鸡蛋",
      });
    }
    if (input.includes("2人一周菜单"))
      return tool("planMeals", { peopleCount: 2, allergies: [], avoidItems: [] });
    if (input.includes("记录血压")) return healthProvider.generate(messages, tools, options);
    if (input.includes("日记"))
      return tool("createNote", {
        title: "合成日记",
        content: input,
        kind: "diary",
        dateExpression: "今天",
      });
    return planningProvider.generate(messages, tools, options);
  },
};
