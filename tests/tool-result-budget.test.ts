import { describe, expect, it, vi } from "vitest";
import Type from "typebox";

import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";
import { estimateContextTokens } from "../src/agent/context.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { defineTool, ToolRegistry } from "../src/tools/registry.ts";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";

const largeResult = "活动详情".repeat(1000);
const largeToolPolicy = new PolicyEngine([{ toolName: "largeTool", effect: "read" }]);

function registryWithLargeTool(execute = vi.fn(() => largeResult)) {
  const registry = new ToolRegistry();
  registry.register(
    defineTool({
      name: "largeTool",
      description: "Returns a large result",
      parameters: Type.Object({}),
      execute,
    }),
  );
  return { registry, execute };
}

function call(id: string) {
  return { id, name: "largeTool", argumentsJson: "{}" };
}

describe("tool result budget", () => {
  it("preserves a large default result and marks results beyond the new limit", async () => {
    const execute = vi.fn(() => "活动详情".repeat(24_000));
    const { registry } = registryWithLargeTool(execute);
    const executor = new ToolExecutor(registry, { policyEngine: largeToolPolicy });
    const full = await executor.execute(call("large-default"));
    expect(JSON.parse(full.content)).toEqual({ ok: true, data: "活动详情".repeat(24_000) });

    execute.mockReturnValue("x".repeat(DEFAULT_CONTENT_LIMITS.toolResultChars + 1));
    const oversized = await executor.execute(call("oversize-default"));
    expect(oversized.content.length).toBeLessThanOrEqual(DEFAULT_CONTENT_LIMITS.toolResultChars);
    expect(JSON.parse(oversized.content)).toMatchObject({
      ok: false,
      truncated: true,
      error: { code: "TOOL_RESULT_TRUNCATED" },
    });
  });

  it("returns valid, marked JSON within one tool's limit", async () => {
    const { registry } = registryWithLargeTool();
    const result = await new ToolExecutor(registry, {
      resultBudget: { maxOutputChars: 256 },
      policyEngine: largeToolPolicy,
    }).execute(call("large_1"));
    const payload = JSON.parse(result.content);

    expect(result.content.length).toBeLessThanOrEqual(256);
    expect(result.toolCallId).toBe("large_1");
    expect(result.name).toBe("largeTool");
    expect(payload).toMatchObject({
      ok: false,
      truncated: true,
      error: { code: "TOOL_RESULT_TRUNCATED" },
    });
    expect(payload.originalChars).toBeGreaterThan(256);
    expect(payload.preview.length).toBeGreaterThan(0);
  });

  it("preserves an oversized error's code as metadata", async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: "largeTool",
      description: "Returns a large error",
      parameters: Type.Object({}),
      invoke: async () => ({
        ok: false,
        error: { code: "SOURCE_UNAVAILABLE", message: "x".repeat(1000) },
      }),
    });

    const result = await new ToolExecutor(registry, {
      resultBudget: { maxOutputChars: 256 },
      policyEngine: largeToolPolicy,
    }).execute(call("error_1"));
    const payload = JSON.parse(result.content);

    expect(result.content.length).toBeLessThanOrEqual(256);
    expect(payload).toMatchObject({
      truncated: true,
      error: { code: "TOOL_RESULT_TRUNCATED" },
      originalCode: "SOURCE_UNAVAILABLE",
    });
  });

  it("rejects a batch before execution when its minimum results cannot fit", async () => {
    const { registry, execute } = registryWithLargeTool();
    const provider = {
      generate: async (): Promise<ModelResponse> => ({
        type: "tool_calls",
        calls: [call("one"), call("two")],
      }),
    };
    const result = await new AgentRuntime(provider, registry, {
      maxRunToolResultChars: 256,
      policyEngine: largeToolPolicy,
    }).run("找活动");

    expect(result.status).toBe("max_tool_result_chars");
    expect(result.toolCalls).toBe(0);
    expect(result.messages.some((message) => message.role === "tool")).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  it("reserves space for every result and keeps tool-call IDs paired", async () => {
    const { registry, execute } = registryWithLargeTool();
    const requests: AgentMessage[][] = [];
    const responses: ModelResponse[] = [
      { type: "tool_calls", calls: [call("one"), call("two")] },
      { type: "final", content: "结果过长，请缩小查询范围。" },
    ];
    const provider = {
      generate: async (messages: AgentMessage[]): Promise<ModelResponse> => {
        requests.push(structuredClone(messages));
        return responses[requests.length - 1]!;
      },
    };
    const result = await new AgentRuntime(provider, registry, {
      maxRunToolResultChars: 512,
      toolResultBudget: { maxOutputChars: 2048 },
      policyEngine: largeToolPolicy,
    }).run("找活动");
    const toolMessages = result.messages.filter((message) => message.role === "tool");

    expect(result.status).toBe("completed");
    expect(result.toolCalls).toBe(2);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(
      toolMessages.map((message) => (message.role === "tool" ? message.toolCallId : null)),
    ).toEqual(["one", "two"]);
    expect(
      toolMessages.reduce((total, message) => total + message.content.length, 0),
    ).toBeLessThanOrEqual(512);
    expect(toolMessages.every((message) => JSON.parse(message.content).truncated === true)).toBe(
      true,
    );
    expect(requests[1].filter((message) => message.role === "tool")).toHaveLength(2);
  });

  it("keeps a successful write recognizable when its result is omitted for context", async () => {
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "largeTool",
        description: "Returns a large successful write receipt",
        parameters: Type.Object({}),
        execute: async () => ({ actionId: "act_1", status: "saved", padding: "x".repeat(8000) }),
      }),
    );
    const provider = {
      generate: async (messages: AgentMessage[]): Promise<ModelResponse> =>
        messages.some((message) => message.role === "tool")
          ? { type: "final", content: "已保存" }
          : { type: "tool_calls", calls: [call("one")] },
    };
    const result = await new AgentRuntime(provider, registry, {
      maxEstimatedInputTokens: 4000,
      policyEngine: largeToolPolicy,
    }).run("保存这条记录");
    const tool = result.messages.find((message) => message.role === "tool");
    expect(tool?.role).toBe("tool");
    const payload = JSON.parse(tool!.content);

    expect(payload).toMatchObject({
      ok: true,
      omittedForContext: true,
      actionId: "act_1",
      status: "saved",
    });
    expect(payload.ok).not.toBe(false);
    expect(result.status).toBe("completed");
  });

  it("counts tool results across model responses", async () => {
    const { registry, execute } = registryWithLargeTool();
    const responses: ModelResponse[] = [
      { type: "tool_calls", calls: [call("one")] },
      { type: "tool_calls", calls: [call("two")] },
    ];
    let modelCalls = 0;
    const provider = {
      generate: async (): Promise<ModelResponse> => responses[modelCalls++]!,
    };
    const result = await new AgentRuntime(provider, registry, {
      maxModelCalls: 3,
      maxRunToolResultChars: 256,
      toolResultBudget: { maxOutputChars: 256 },
      policyEngine: largeToolPolicy,
    }).run("找活动");

    expect(result.status).toBe("max_tool_result_chars");
    expect(result.modelCalls).toBe(2);
    expect(result.toolCalls).toBe(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.messages.filter((message) => message.role === "tool")).toHaveLength(1);
  });

  it("reduces large Chinese tool results before the next model request", async () => {
    const { registry } = registryWithLargeTool();
    const requests: AgentMessage[][] = [];
    const responses: ModelResponse[] = [
      { type: "tool_calls", calls: [call("one"), call("two")] },
      { type: "final", content: "请缩小活动查询范围。" },
    ];
    const provider = {
      generate: async (messages: AgentMessage[]): Promise<ModelResponse> => {
        requests.push(structuredClone(messages));
        return responses[requests.length - 1]!;
      },
    };
    const result = await new AgentRuntime(provider, registry, {
      policyEngine: largeToolPolicy,
      maxEstimatedInputTokens: 6000,
    }).run("找活动");
    const toolMessages = requests[1]?.filter((message) => message.role === "tool") ?? [];

    expect(result.status).toBe("completed");
    expect(toolMessages).toHaveLength(2);
    expect(
      toolMessages.some((message) => {
        const payload = JSON.parse(message.content);
        return payload.omittedForContext === true && payload.ok === true;
      }),
    ).toBe(true);
    expect(estimateContextTokens(requests[1], registry.listSpecs())).toBeLessThanOrEqual(6000);
  });
});
