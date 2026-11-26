import { describe, it, expect } from "vitest";
import { historyRecallIntent } from "../src/memory/intent.ts";
import { normalizePreference, hasPreferenceIntent } from "../src/domains/preferences.ts";
import { foodRestrictions } from "../src/domains/meals/preferences.ts";
const context = {
  sessionId: "s",
  requestId: "r",
  referenceAt: "2026-10-24T06:00:00.000Z",
  timeZone: "Asia/Shanghai",
  input: "请记住：不吃香菜",
};
describe("B5 trusted recall and preferences", () => {
  it.each([
    ["我们上次聊了什么？", "recent"],
    ["我们上次聊了什么？请参考已保存的对话。", "recent"],
    ["上次聊了什么菜？", "search"],
    ["最近聊过哪些话题", "recent"],
    ["帮我查找以前关于菜谱的对话", "search"],
    ["上次推荐过什么菜？", "search"],
    ["我以前住北京", undefined],
    ["今天心情不错", undefined],
    ["不用参考以前的对话", undefined],
  ])("recognizes explicit intent: %s", (text, mode) =>
    expect(historyRecallIntent(text)).toBe(mode),
  );
  it("requires current explicit intent and verbatim preference evidence", () => {
    const input = { category: "food", key: "avoid_coriander", text: "不吃香菜" };
    expect(normalizePreference("createPreference", input, context).preview.text).toBe("不吃香菜");
    expect(() =>
      normalizePreference("createPreference", input, { ...context, input: "聊聊天" }),
    ).toThrow("PREFERENCE_INTENT_REQUIRED");
    expect(() =>
      normalizePreference("createPreference", { ...input, text: "不吃芹菜" }, context),
    ).toThrow("PREFERENCE_EVIDENCE_REQUIRED");
    expect(() =>
      normalizePreference("createPreference", { ...input, userId: "other" }, context),
    ).toThrow("INVALID_PREFERENCE_INPUT");
    expect(hasPreferenceIntent("不要记住我不吃香菜")).toBe(false);
  });
  it("keeps dislikes separate from allergies and does not infer food restrictions from health text", () => {
    expect(foodRestrictions("不吃香菜和芹菜")).toEqual({
      allergies: [],
      avoidItems: ["香菜", "芹菜"],
    });
    expect(foodRestrictions("过敏：花生、虾")).toEqual({
      allergies: ["花生", "虾"],
      avoidItems: [],
    });
    expect(foodRestrictions("血糖5.8，应该少吃糖吗")).toEqual({ allergies: [], avoidItems: [] });
  });
});
