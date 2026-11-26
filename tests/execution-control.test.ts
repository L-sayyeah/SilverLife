import { describe, expect, it, vi } from "vitest";
import Type from "typebox";

import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";
import type { LLMProvider, ToolSpec } from "../src/llm/provider.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";
import { ContextCompactor } from "../src/agent/compaction.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { defineTool, ToolRegistry } from "../src/tools/registry.ts";

const call = { id: "call_1", name: "slowTool", argumentsJson: "{}" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("execution control", () => {
  it("cancels while waiting for context compaction", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const pending = deferred<string>();
    const compactor = new ContextCompactor(
      {
        summarize: async () => {
          started.resolve();
          return pending.promise;
        },
      },
      { maxEstimatedInputTokens: 1000, triggerRatio: 0.01, keepRecentTurns: 1 },
    );
    const generate = vi.fn(async (): Promise<ModelResponse> => ({
      type: "final",
      content: "late",
    }));
    const run = new AgentRuntime({ generate }, new ToolRegistry(), {
      compactor,
      maxEstimatedInputTokens: 1000,
    }).run(
      "new question",
      [
        { role: "user", content: "old question" },
        { role: "assistant", content: "old answer" },
      ],
      { signal: controller.signal },
    );

    await started.promise;
    controller.abort();

    await expect(run).resolves.toMatchObject({
      status: "cancelled",
      modelCalls: 0,
      toolCalls: 0,
    });
    expect(generate).not.toHaveBeenCalled();
    pending.resolve("late summary");
  });

  it("does not call the model when the run is already cancelled", async () => {
    const generate = vi.fn(async (): Promise<ModelResponse> => ({
      type: "final",
      content: "late",
    }));
    const registry = new ToolRegistry();
    const controller = new AbortController();
    controller.abort();

    const result = await new AgentRuntime({ generate }, registry).run("hello", [], {
      signal: controller.signal,
    });

    expect(result).toMatchObject({ status: "cancelled", modelCalls: 0, toolCalls: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("stops waiting for a model response after cancellation", async () => {
    const pending = deferred<ModelResponse>();
    const started = deferred<void>();
    const provider: LLMProvider = {
      generate(_messages: AgentMessage[], _tools: ToolSpec[], options) {
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        expect(options?.signal?.aborted).toBe(false);
        started.resolve();
        return pending.promise;
      },
    };
    const controller = new AbortController();
    const resultPromise = new AgentRuntime(provider, new ToolRegistry()).run("hello", [], {
      signal: controller.signal,
    });

    await started.promise;
    controller.abort();

    await expect(resultPromise).resolves.toMatchObject({
      status: "cancelled",
      modelCalls: 1,
      toolCalls: 0,
    });
    pending.resolve({ type: "final", content: "late" });
  });

  it("cancels an active tool batch without starting another tool", async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const pending = deferred<string>();
    const execute = vi.fn(async () => {
      started.resolve();
      return pending.promise;
    });
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "slowTool",
        description: "test tool",
        parameters: Type.Object({}),
        execute,
      }),
    );
    const generate = vi.fn(async (): Promise<ModelResponse> => ({
      type: "tool_calls",
      calls: [call, { ...call, id: "call_2" }],
    }));
    const resultPromise = new AgentRuntime({ generate }, registry, {
      policyEngine: new PolicyEngine([{ toolName: "slowTool", effect: "read" }]),
    }).run("hello", [], { signal: controller.signal });

    await started.promise;
    controller.abort();

    const result = await resultPromise;
    expect(result).toMatchObject({
      status: "cancelled",
      modelCalls: 1,
      toolCalls: 0,
    });
    // 取消后仍要补齐 tool 结果，避免返回的历史出现未配对的 tool_calls。
    expect(result.messages.filter((message) => message.role === "tool")).toMatchObject([
      { toolCallId: "call_1" },
      { toolCallId: "call_2" },
    ]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
    pending.resolve("late");
  });

  it("pairs already-completed results when cancellation happens between tools", async () => {
    const controller = new AbortController();
    const secondStarted = deferred<void>();
    const pendingSecond = deferred<string>();
    let calls = 0;
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "slowTool",
        description: "test tool",
        parameters: Type.Object({}),
        execute: async () => {
          calls += 1;
          if (calls === 1) return "first done";
          secondStarted.resolve();
          return pendingSecond.promise;
        },
      }),
    );
    const generate = vi.fn(async (): Promise<ModelResponse> => ({
      type: "tool_calls",
      calls: [call, { ...call, id: "call_2" }],
    }));
    const resultPromise = new AgentRuntime({ generate }, registry, {
      policyEngine: new PolicyEngine([{ toolName: "slowTool", effect: "read" }]),
    }).run("hello", [], { signal: controller.signal });

    await secondStarted.promise;
    controller.abort();
    const result = await resultPromise;

    expect(result.status).toBe("cancelled");
    expect(result.messages.filter((message) => message.role === "tool")).toMatchObject([
      { toolCallId: "call_1", content: expect.stringContaining("first done") },
      { toolCallId: "call_2", content: expect.stringContaining("RUN_ENDED_BEFORE_TOOL_RESULT") },
    ]);
    pendingSecond.resolve("late");
  });

  it("returns a tool timeout result when the tool does not finish", async () => {
    const pending = deferred<string>();
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "slowTool",
        description: "test tool",
        parameters: Type.Object({}),
        execute: () => pending.promise,
      }),
    );

    const result = await new ToolExecutor(registry, {
      timeoutMs: 5,
      policyEngine: new PolicyEngine([{ toolName: "slowTool", effect: "read" }]),
    }).execute(call);
    expect(JSON.parse(result.content)).toMatchObject({
      ok: false,
      error: { code: "TOOL_TIMEOUT" },
    });
    pending.resolve("late");
  });
});
