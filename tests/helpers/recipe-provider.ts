import type { LLMProvider } from "../../src/llm/provider.ts";

/** 独立 Fake Provider；测试不会发送网络请求。 */
export function recipeProvider(): LLMProvider {
  return {
    async generate(messages, tools) {
      if (tools.length) throw new Error("Workflow LLM must not receive tools");
      const data = JSON.parse(messages.find((m) => m.role === "user")?.content ?? "{}");
      if (data.node === "select-recipe")
        return {
          type: "final",
          content: JSON.stringify({ selectedRecipeNames: data.recipeNames.slice(0, 1) }),
        };
      const evidence = [
        data.currentInput,
        data.originalInput,
        ...data.relevantConversation
          .filter((entry: { source: string }) => entry.source === "user")
          .map((entry: { content: string }) => entry.content),
      ].join("\n");
      const ingredients = ["番茄", "鸡蛋", "土豆", "青菜"].filter(
        (name) => evidence.includes(name) || (name === "番茄" && evidence.includes("西红柿")),
      );
      return {
        type: "final",
        content: JSON.stringify({
          ingredients,
          preferences: evidence.includes("清淡") ? ["清淡"] : [],
        }),
      };
    },
  };
}
