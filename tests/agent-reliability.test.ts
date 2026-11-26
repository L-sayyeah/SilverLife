import { describe, expect, it } from "vitest";

import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";

import type { LLMProvider } from "../src/llm/provider.ts";

import type { AgentRuntimeOptions } from "../src/agent/runtime.ts";

import type { AgentTraceEvent } from "../src/agent/trace.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";
import { ContextCompactor } from "../src/agent/compaction.ts";
import { PolicyEngine } from "../src/policy/engine.ts";

import { ToolRegistry } from "../src/tools/registry.ts";

import { searchRecipesTool } from "../src/tools/recipes.ts";

class ScriptedProvider implements LLMProvider {
  public readonly requests: AgentMessage[][] = [];

  private index = 0;

  constructor(private readonly responses: Array<ModelResponse | Error>) {}

  async generate(messages: AgentMessage[]): Promise<ModelResponse> {
    this.requests.push(structuredClone(messages));

    const response = this.responses[this.index++];

    if (!response) {
      throw new Error("No more scripted responses");
    }

    if (response instanceof Error) {
      throw response;
    }

    return response;
  }
}

function toolCall(id: string, ingredients: unknown) {
  return {
    id,
    name: "searchRecipes",
    argumentsJson: JSON.stringify({
      ingredients,
    }),
  };
}

function setup(responses: Array<ModelResponse | Error>, options: AgentRuntimeOptions = {}) {
  const registry = new ToolRegistry();
  registry.register(searchRecipesTool);

  const provider = new ScriptedProvider(responses);

  const events: AgentTraceEvent[] = [];

  const agent = new AgentRuntime(provider, registry, {
    policyEngine: new PolicyEngine([{ toolName: "searchRecipes", effect: "read" }]),
    ...options,
    onEvent: (event) => {
      events.push(event);
      options.onEvent?.(event);
    },
  });

  return {
    agent,
    provider,
    events,
  };
}

describe("Agent Runtime Reliability", () => {
  it("records a direct model response", async () => {
    const { agent, events } = setup([
      {
        type: "final",
        content: "您好！",
      },
    ]);

    const result = await agent.run("你好");

    expect(result.status).toBe("completed");
    expect(result.modelCalls).toBe(1);
    expect(result.toolCalls).toBe(0);

    expect(events.map((e) => e.type)).toEqual([
      "run_started",
      "context_built",
      "state_changed",
      "model_requested",
      "model_responded",
      "state_changed",
      "run_finished",
    ]);
  });

  it("does not report a model request when context building fails", async () => {
    const { agent, events, provider } = setup([], { maxEstimatedInputTokens: 1 });

    await expect(agent.run("你好")).rejects.toThrow("Context budget exceeded");

    expect(provider.requests).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual([
      "run_started",
      "state_changed",
      "run_failed",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "run_failed", stage: "context" });
  });

  it("falls back to context trimming when summarization fails", async () => {
    const compactor = new ContextCompactor(
      {
        summarize: async () => {
          throw new Error("Summary unavailable");
        },
      },
      { maxEstimatedInputTokens: 1000, triggerRatio: 0.01, keepRecentTurns: 1 },
    );
    const { agent, events } = setup([{ type: "final", content: "继续交流。" }], {
      // Isolate trimming from the size of the production communication policy.
      systemPrompt: "SilverLife compaction fixture.",
      compactor,
      maxEstimatedInputTokens: 1000,
    });

    const result = await agent.run("现在的问题", [
      { role: "user", content: "之前的问题" },
      { role: "assistant", content: "之前的回答" },
    ]);

    expect(result.status).toBe("completed");
    expect(result.contextState).toEqual({ summary: null, compactedTurnCount: 0 });
    expect(events).toContainEqual({ type: "compaction_failed", errorType: "Error" });
  });

  it("records a complete tool cycle", async () => {
    const { agent, events, provider } = setup([
      {
        type: "tool_calls",
        calls: [toolCall("call_001", ["番茄", "鸡蛋"])],
      },
      {
        type: "final",
        content: "推荐您做番茄炒蛋。",
      },
    ]);

    const result = await agent.run("番茄和鸡蛋可以做什么？");

    expect(result.status).toBe("completed");
    expect(result.modelCalls).toBe(2);
    expect(result.toolCalls).toBe(1);

    const toolEvent = events.find((event) => event.type === "tool_finished");

    expect(toolEvent).toMatchObject({
      type: "tool_finished",
      toolCallId: "call_001",
      ok: true,
    });

    // 验证第二次模型请求包含工具结果
    const secondRequest = provider.requests[1];

    expect(
      secondRequest?.some(
        (message) => message.role === "tool" && message.toolCallId === "call_001",
      ),
    ).toBe(true);
  });

  it("rejects a batch exceeding tool budget", async () => {
    const { agent, provider } = setup(
      [
        {
          type: "tool_calls",
          calls: [toolCall("call_a", ["番茄"]), toolCall("call_b", ["菠菜"])],
        },
      ],
      {
        maxModelCalls: 3,
        maxToolCalls: 1,
      },
    );

    const result = await agent.run("查找两道菜");

    expect(result.status).toBe("max_tool_calls");
    expect(result.modelCalls).toBe(1);
    expect(result.toolCalls).toBe(0);
    expect(provider.requests).toHaveLength(1);

    // 超预算批次中，一个工具都没有执行
    expect(result.messages.filter((message) => message.role === "tool")).toHaveLength(0);
  });

  it("limits total tools across model responses", async () => {
    const { agent } = setup(
      [
        {
          type: "tool_calls",
          calls: [toolCall("call_1", ["番茄"])],
        },
        {
          type: "tool_calls",
          calls: [toolCall("call_2", ["菠菜"])],
        },
      ],
      {
        maxModelCalls: 4,
        maxToolCalls: 1,
      },
    );

    const result = await agent.run("先查番茄，再查菠菜");

    expect(result.status).toBe("max_tool_calls");
    expect(result.modelCalls).toBe(2);
    expect(result.toolCalls).toBe(1);
  });

  it("does not execute tools on the last model call", async () => {
    const { agent } = setup(
      [
        {
          type: "tool_calls",
          calls: [toolCall("call_final", ["番茄"])],
        },
      ],
      {
        maxModelCalls: 1,
        maxToolCalls: 5,
      },
    );

    const result = await agent.run("查找菜谱");

    expect(result.status).toBe("max_model_calls");
    expect(result.modelCalls).toBe(1);
    expect(result.toolCalls).toBe(0);
  });

  it("records validation failure as a tool event", async () => {
    const { agent, events } = setup([
      {
        type: "tool_calls",
        calls: [toolCall("call_invalid", 123)],
      },
      {
        type: "final",
        content: "查询参数不正确。",
      },
    ]);

    const result = await agent.run("查找菜谱");

    expect(result.status).toBe("completed");

    expect(events.find((e) => e.type === "tool_finished")).toMatchObject({
      type: "tool_finished",
      ok: false,
      errorCode: "INVALID_ARGUMENTS",
      outputChars: expect.any(Number),
    });
  });

  it("does not let a trace handler crash the agent", async () => {
    const { agent } = setup(
      [
        {
          type: "final",
          content: "您好。",
        },
      ],
      {
        onEvent: () => {
          throw new Error("Trace collector failed");
        },
      },
    );

    const result = await agent.run("你好");

    expect(result.status).toBe("completed");
  });

  it("emits run_failed when the provider throws", async () => {
    const { agent, events } = setup([new Error("Simulated model failure")]);

    await expect(agent.run("你好")).rejects.toThrow("Simulated model failure");

    expect(events.at(-1)).toMatchObject({
      type: "run_failed",
      stage: "model",
    });
  });

  it("rejects duplicate tool call IDs", async () => {
    const { agent, events } = setup([
      {
        type: "tool_calls",
        calls: [toolCall("same_id", ["番茄"]), toolCall("same_id", ["鸡蛋"])],
      },
    ]);

    await expect(agent.run("查找菜谱")).rejects.toThrow("duplicate tool call IDs");

    expect(events.at(-1)).toMatchObject({
      type: "run_failed",
      stage: "protocol",
    });
  });
});
