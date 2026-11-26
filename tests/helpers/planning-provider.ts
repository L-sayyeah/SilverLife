import { randomUUID } from "node:crypto";
import type { LLMProvider } from "../../src/llm/provider.ts";
import { tripForm, calendarForm } from "./task-form-fixture.ts";
/** Deterministic synthetic model; actual Runtime, Policy, Executor and Workflow code still run. */
export const planningProvider: LLMProvider = {
  async generate(messages, tools) {
    const tool = (name: string, args: unknown) => ({
      type: "tool_calls" as const,
      calls: [{ id: randomUUID(), name, argumentsJson: JSON.stringify(args) }],
    });
    if (!tools.length) {
      const user = messages.find((m) => m.role === "user");
      if (!user?.content?.startsWith("{")) return { type: "final", content: "合成普通聊天回复" };
      const d = JSON.parse(user.content ?? "{}"),
        source = `${(d.relevantConversation ?? [])
          .filter((m: { role: string }) => m.role === "user")
          .map((m: { content: string }) => m.content)
          .join("\n")}\n${d.original ?? ""}\n${d.input ?? ""}`;
      if ("peopleCount" in (d.confirmed ?? {}))
        return {
          type: "final",
          content: JSON.stringify({
            peopleCount: /2|两/u.test(source) ? 2 : null,
            allergies: source.includes("花生") ? ["花生"] : [],
            avoidItems: [],
          }),
        };
      // A fresh task can leave fields open even with a previous route in history.
      if (String(d.input ?? "").includes("起点和交通方式我稍后补充"))
        return {
          type: "final",
          content: JSON.stringify({ origin: "", destination: "北京故宫", city: "北京", mode: "" }),
        };
      return {
        type: "final",
        content: JSON.stringify({
          origin: source.includes("起点是起点") ? "起点" : "",
          destination: source.includes("北京故宫")
            ? "北京故宫"
            : source.includes("终点")
              ? "终点"
              : "",
          city: source.includes("北京") ? "北京" : "",
          mode: source.includes("步行") ? "walking" : "",
        }),
      };
    }
    if (messages.at(-1)?.role === "tool")
      return { type: "final", content: "已查询，请查看本条消息中的结果或确认卡。" };
    const input = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    if (input.includes("复杂出行")) return tool("requestTaskForm", tripForm);
    if (input.includes("复杂计划")) return tool("requestTaskForm", calendarForm);
    if (input.includes("西安北站") && input.includes("西安交通大学"))
      return tool("planRoute", {
        origin: "西安北站",
        destination: "西安交通大学",
        mode: "transit",
        dateExpression: "明天",
        time: "上午9点钟",
      });
    if (input.includes("备忘录"))
      return tool("createNote", { title: "合成备忘录", content: input, kind: "memo" });
    if (input.includes("菜单")) return tool("startWorkflow", { workflowId: "meal-planning" });
    if (input.includes("行程")) return tool("startWorkflow", { workflowId: "trip-planning" });
    if (input.includes("路线"))
      return tool("planRoute", {
        origin: "116.3,39.3",
        destination: input.includes("改变起点") ? "116.5,39.5" : "116.4,39.4",
        city: "北京",
        mode: "walking",
      });
    if (input.includes("菜谱")) return tool("findRecipes", { query: "西红柿炒鸡蛋" });
    return { type: "final", content: "合成普通聊天回复" };
  },
};
