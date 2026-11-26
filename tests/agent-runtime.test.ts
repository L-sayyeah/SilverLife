import { describe, expect, it, vi } from "vitest";

import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";

import type { LLMProvider, ToolSpec } from "../src/llm/provider.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { searchRecipesTool } from "../src/tools/recipes.ts";

// 可编排的模拟模型
class ScriptedProvider implements LLMProvider {
  readonly requests: Array<{
    messages: AgentMessage[];
    tools: ToolSpec[];
  }> = [];

  private index = 0;

  constructor(private readonly responses: ModelResponse[]) {}

  async generate(messages: AgentMessage[], tools: ToolSpec[]): Promise<ModelResponse> {
    this.requests.push({
      messages: structuredClone(messages),
      tools: structuredClone(tools),
    });

    const response = this.responses[this.index++];

    if (!response) {
      throw new Error("Fake model responses exhausted");
    }

    return response;
  }
}

function createAgent(responses: ModelResponse[], maxModelCalls = 5) {
  const registry = new ToolRegistry();
  registry.register(searchRecipesTool);

  const provider = new ScriptedProvider(responses);

  const agent = new AgentRuntime(provider, registry, {
    maxModelCalls,
    policyEngine: new PolicyEngine([{ toolName: "searchRecipes", effect: "read" }]),
  });

  return { agent, provider };
}

describe("AgentRuntime", () => {
  it("offers only permitted tools and rejects an unlisted tool call", async () => {
    const registry = new ToolRegistry();
    const invoke = vi.fn(searchRecipesTool.invoke);
    registry.register({ ...searchRecipesTool, invoke });
    const provider = new ScriptedProvider([
      {
        type: "tool_calls",
        calls: [{ id: "call_blocked", name: "searchRecipes", argumentsJson: "{}" }],
      },
      { type: "final", content: "无法执行该工具。" },
    ]);
    const agent = new AgentRuntime(provider, registry);

    const result = await agent.run("查找菜谱");
    const toolMessage = result.messages.find((message) => message.role === "tool");

    expect(result.status).toBe("completed");
    expect(provider.requests[0].tools).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    expect(toolMessage && JSON.parse(toolMessage.content)).toMatchObject({
      ok: false,
      error: { code: "POLICY_UNDECLARED_TOOL" },
    });
  });

  it("does not offer write tools to the model", async () => {
    const registry = new ToolRegistry();
    registry.register(searchRecipesTool);
    const provider = new ScriptedProvider([{ type: "final", content: "完成" }]);
    const agent = new AgentRuntime(provider, registry, {
      policyEngine: new PolicyEngine([
        { toolName: "searchRecipes", effect: "write", enabled: true },
      ]),
    });

    await agent.run("你好");

    expect(provider.requests[0].tools).toEqual([]);
  });

  it("returns a direct response without tools", async () => {
    const { agent, provider } = createAgent([
      {
        type: "final",
        content: "您好，很高兴和您聊天。",
      },
    ]);

    const result = await agent.run("你好");

    expect(result.status).toBe("completed");
    expect(result.text).toContain("您好");
    expect(result.modelCalls).toBe(1);
    expect(result.toolCalls).toBe(0);
    expect(provider.requests).toHaveLength(1);
  });

  it("executes a tool and sends its result back", async () => {
    const { agent, provider } = createAgent([
      {
        type: "tool_calls",
        calls: [
          {
            id: "call_001",
            name: "searchRecipes",
            argumentsJson: JSON.stringify({
              ingredients: ["番茄", "鸡蛋"],
            }),
          },
        ],
      },
      {
        type: "final",
        content: "推荐您尝试番茄炒蛋。",
      },
    ]);

    const result = await agent.run("番茄和鸡蛋可以做什么？");

    expect(result.status).toBe("completed");
    expect(result.modelCalls).toBe(2);
    expect(result.toolCalls).toBe(1);
    expect(result.text).toContain("番茄炒蛋");

    // 第二次模型请求必须包含工具执行结果
    const secondRequest = provider.requests[1];

    const toolMessage = secondRequest.messages.find((message) => message.role === "tool");

    if (!toolMessage || toolMessage.role !== "tool") {
      throw new Error("Expected tool message");
    }

    expect(toolMessage.toolCallId).toBe("call_001");

    const payload = JSON.parse(toolMessage.content);

    expect(payload.ok).toBe(true);
    expect(payload.data.total).toBe(1);
  });

  it("handles multiple tool calls in one response", async () => {
    const { agent, provider } = createAgent([
      {
        type: "tool_calls",
        calls: [
          {
            id: "call_a",
            name: "searchRecipes",
            argumentsJson: JSON.stringify({
              ingredients: ["番茄"],
            }),
          },
          {
            id: "call_b",
            name: "searchRecipes",
            argumentsJson: JSON.stringify({
              ingredients: ["菠菜"],
            }),
          },
        ],
      },
      {
        type: "final",
        content: "找到了两组菜谱。",
      },
    ]);

    const result = await agent.run("帮我找两类菜");

    expect(result.status).toBe("completed");
    expect(result.toolCalls).toBe(2);

    const results = provider.requests[1].messages.filter((message) => message.role === "tool");

    expect(results).toHaveLength(2);

    expect(results.map((message) => (message.role === "tool" ? message.toolCallId : null))).toEqual(
      ["call_a", "call_b"],
    );
  });

  it("feeds tool errors back to the model", async () => {
    const { agent, provider } = createAgent([
      {
        type: "tool_calls",
        calls: [
          {
            id: "call_bad",
            name: "searchRecipes",
            argumentsJson: JSON.stringify({
              ingredients: 123,
            }),
          },
        ],
      },
      {
        type: "final",
        content: "暂时无法完成菜谱查询。",
      },
    ]);

    const result = await agent.run("帮我查菜谱");

    expect(result.status).toBe("completed");

    const toolMessage = provider.requests[1].messages.find((message) => message.role === "tool");

    if (!toolMessage || toolMessage.role !== "tool") {
      throw new Error("Expected tool result");
    }

    const payload = JSON.parse(toolMessage.content);

    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("INVALID_ARGUMENTS");
  });

  it("stops when model-call budget is exhausted", async () => {
    const { agent, provider } = createAgent(
      [
        {
          type: "tool_calls",
          calls: [
            {
              id: "call_loop",
              name: "searchRecipes",
              argumentsJson: JSON.stringify({
                ingredients: ["番茄"],
              }),
            },
          ],
        },
      ],
      1,
    );

    const result = await agent.run("推荐一道菜");

    expect(result.status).toBe("max_model_calls");
    expect(result.text).toBeNull();
    expect(result.modelCalls).toBe(1);
    expect(result.toolCalls).toBe(0);
    expect(provider.requests).toHaveLength(1);
  });

  it("preserves history without mutating it", async () => {
    const { agent } = createAgent([
      {
        type: "final",
        content: "您可以选择清淡一些的做法。",
      },
    ]);

    const history: AgentMessage[] = [
      {
        role: "user",
        content: "我不喜欢太辣的菜。",
      },
      {
        role: "assistant",
        content: "好的，我会考虑您的偏好。",
      },
    ];

    const result = await agent.run("推荐一道晚餐", history);

    expect(history).toHaveLength(2);

    expect(result.messages.filter((message) => message.role === "system")).toHaveLength(1);

    expect(
      result.messages.some(
        (message) => message.role === "user" && message.content === "我不喜欢太辣的菜。",
      ),
    ).toBe(true);
  });
});
