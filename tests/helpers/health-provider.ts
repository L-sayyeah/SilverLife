import { randomUUID } from "node:crypto";
import type { LLMProvider } from "../../src/llm/provider.ts";
/** Synthetic model for real Runtime/Policy/confirmation/browser tests. No network. */
export const healthProvider: LLMProvider = {
  async generate(messages) {
    if (messages.at(-1)?.role === "tool")
      return { type: "final", content: "请查看本条消息里的结果或确认卡，确认后才保存。" };
    const text = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const tool = (name: string, args: unknown) => ({
      type: "tool_calls" as const,
      calls: [{ id: randomUUID(), name, argumentsJson: JSON.stringify(args) }],
    });
    if (text.includes("趋势"))
      return tool("showHealthTrend", {
        metric: "blood_pressure",
        from: "2026-10-01",
        to: "2026-10-24",
      });
    if (text.includes("科普"))
      return tool("searchHealthKnowledge", { query: "血压血糖记录与复诊准备" });
    if (text.includes("复诊提醒"))
      return tool("createCalendarEvent", {
        title: "复诊",
        dateExpression: "2026-11-01",
        time: "上午9点",
        reminderMinutesBefore: 60,
      });
    if (text.includes("记录血压"))
      return tool("createHealthRecord", {
        metric: "blood_pressure",
        reading: "130/80",
        unit: "mmHg",
        dateExpression: text.includes("2026-10-22") ? "2026-10-22" : "2026-10-23",
        note: "合成测试记录",
      });
    return { type: "final", content: "合成普通聊天回复，不自动保存健康记录。" };
  },
};
