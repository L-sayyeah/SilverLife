import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { LLMProvider } from "../../src/llm/provider.ts";
import type { ConversationRoutingContext } from "../../src/routing/types.ts";
import { planningFixture } from "./planning-fixture.ts";

export const returnTripInput =
  "从创新港地铁站A口（5号线）出发，到阿房宫南地铁站A口（5号线），公交或地铁。";
export const returnTripOrigin = "108.656257,34.249784";
export const returnTripDestination = "108.824547,34.252707";

/** Synthetic providers; production App, routing, Executor and storage remain real. */
export function returnTripFixture(options: { unexpectedNotice?: boolean } = {}) {
  const seen: ConversationRoutingContext[] = [];
  const remote = planningFixture({
    includeAround: true,
    places: {
      创新港地铁站A口: { location: returnTripOrigin, city: "西安市" },
      阿房宫南地铁站A口: { location: returnTripDestination, city: "西安市" },
    },
  });
  const provider: LLMProvider = {
    async generate(messages, tools) {
      const last = messages.at(-1)!;
      if (last.role === "tool")
        return {
          type: "final",
          content:
            options.unexpectedNotice && last.name.includes("around_search")
              ? "意外消息（模拟服务通知）：\n两者皆妥。"
              : "合成查询已完成，请查看本条消息。",
        };
      const input = last.content ?? "";
      if (input === returnTripInput)
        return {
          type: "tool_calls",
          calls: [
            {
              id: randomUUID(),
              name: "planRoute",
              argumentsJson: JSON.stringify({
                origin: "创新港地铁站A口",
                destination: "阿房宫南地铁站A口",
                city: "西安",
                mode: "transit",
              }),
            },
          ],
        };
      const memory = messages.find(
        (m) => m.role === "assistant" && m.content?.startsWith("以下是应用读取的记忆资料"),
      );
      const payload = memory?.content
        ? JSON.parse(memory.content.slice(memory.content.indexOf("\n") + 1))
        : {};
      const conversation: ConversationRoutingContext | undefined = payload.conversation
        ? JSON.parse(payload.conversation)
        : undefined;
      if (conversation) seen.push(conversation);
      if (/^陪我聊/u.test(input)) return { type: "final", content: "合成闲聊回复。" };
      if (input === "你知道我回到哪里吗") {
        if (conversation?.locationFocus?.endpoint === "origin")
          return { type: "final", content: `您指的是${conversation.route?.origin.name}。` };
        assert.equal(conversation?.locationFocus?.endpoint, "unknown");
        return { type: "final", content: "您还没说回到哪里。" };
      }
      if (input === "我返回之前出发的地方" || input === "创新港忘记了吗") {
        assert.equal(conversation?.locationFocus?.endpoint, "origin");
        assert.equal(conversation?.route?.origin.name, "创新港地铁站A口");
        return {
          type: "final",
          content: "您说的是创新港地铁站A口。要我帮您找创新港站附近的餐厅吗？",
        };
      }
      if (/不用给我菜谱|其他菜系/u.test(input))
        return {
          type: "final",
          content: "可以参考清淡、不太甜的家常菜；这些不是已核实的餐厅菜单。",
        };
      if (input === "推荐吧" || input === "现在知道我是什么意思了吧" || /附近的餐厅/u.test(input)) {
        assert.ok(conversation?.route);
        const tool = tools.find((t) => t.name.includes("maps_around_search"));
        assert.ok(tool, "AROUND_TOOL_WAS_NOT_PRELOADED");
        if (input === "推荐吧") {
          assert.equal(conversation.locationFocus?.endpoint, "origin");
          assert.match(conversation.recentMessages?.at(-1)?.content ?? "", /创新港站附近的餐厅/u);
        }
        if (input === "现在知道我是什么意思了吧") {
          assert.equal(conversation.locationFocus?.endpoint, "origin");
          assert.equal(conversation.lookupRequest?.intent, "travel.place.around");
        }
        const place =
          conversation.locationFocus?.endpoint === "origin"
            ? conversation.route.origin
            : conversation.route.destination;
        return {
          type: "tool_calls",
          calls: [
            {
              id: randomUUID(),
              name: tool.name,
              argumentsJson: JSON.stringify({ location: place.coordinates, keywords: "餐厅" }),
            },
          ],
        };
      }
      return { type: "final", content: "合成普通回复。" };
    },
  };
  return { provider, remote, seen };
}
