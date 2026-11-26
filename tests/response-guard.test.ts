import { describe, expect, it, vi } from "vitest";
import { guardNearbyReply, guardAgentReplies } from "../src/app/response-guard.ts";
import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";

const notice: ModelResponse = { type: "final", content: "意外消息（模拟服务通知）：\n两者皆妥。" };
const tool: AgentMessage = {
  role: "tool",
  name: "approved-around",
  toolCallId: "c",
  content: JSON.stringify({
    ok: true,
    data: {
      text: JSON.stringify({ pois: [{ name: "合成餐厅", address: "合成地址", distance: "300" }] }),
    },
  }),
};
const names = new Set(["approved-around"]);
const messages: AgentMessage[] = [
  { role: "user", content: "推荐吧" },
  {
    role: "assistant",
    content: null,
    toolCalls: [{ id: "c", name: "approved-around", argumentsJson: "{}" }],
  },
  tool,
];
describe("unexpected service-notice response guard", () => {
  it("uses only current approved successful POIs without another model request", async () => {
    const generate = vi.fn(async () => notice);
    const response = await guardAgentReplies({ generate }, names).generate(messages, []);
    expect(response).toMatchObject({ type: "final", content: expect.stringContaining("合成餐厅") });
    expect(JSON.stringify(response)).toContain("合成地址");
    expect(JSON.stringify(response)).toContain("300米");
    expect(JSON.stringify(response)).not.toMatch(/模拟服务通知|两者皆妥/u);
    expect(generate).toHaveBeenCalledOnce();
  });
  it("does not borrow historical, failed or unapproved results or change legitimate quoted text", () => {
    expect(
      guardNearbyReply(notice, [...messages, { role: "user", content: "新的话题" }], names),
    ).toBe(notice);
    expect(guardNearbyReply(notice, messages, new Set())).toBe(notice);
    expect(
      guardNearbyReply(
        notice,
        [...messages.slice(0, -1), { ...tool, content: '{"ok":false}' }],
        names,
      ),
    ).toBe(notice);
    expect(
      guardNearbyReply(
        notice,
        [{ role: "user", content: "请翻译这条模拟服务通知" }, ...messages.slice(1)],
        names,
      ),
    ).toBe(notice);
    const valid: ModelResponse = { type: "final", content: "附近有合成餐厅。" };
    expect(guardNearbyReply(valid, messages, names)).toBe(valid);
  });
});
