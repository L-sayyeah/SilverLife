import { describe, expect, it, vi } from "vitest";
import Type from "typebox";

import { RunCancelledError } from "../src/agent/abort.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import type { AgentTraceEvent } from "../src/agent/trace.ts";
import type { ModelResponse } from "../src/agent/types.ts";
import type { LLMProvider, ToolSpec } from "../src/llm/provider.ts";
import type { PolicyAuditEvent } from "../src/policy/approval.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { defineTool, ToolRegistry } from "../src/tools/registry.ts";

const call = { id: "write_1", name: "createReminder", argumentsJson: '{"time":"20:00"}' };

function setup() {
  const execute = vi.fn(async (input: { time: string }) => ({ created: input.time }));
  const registry = new ToolRegistry();
  registry.register(
    defineTool({
      name: "createReminder",
      description: "创建提醒",
      parameters: Type.Object({ time: Type.String() }),
      execute,
    }),
  );
  const policyEngine = new PolicyEngine([{ toolName: "createReminder", effect: "write" }]);
  return { registry, policyEngine, execute };
}

describe("tool approval", () => {
  it("executes a write tool only after explicit approval and emits audit events", async () => {
    const { registry, policyEngine, execute } = setup();
    const events: PolicyAuditEvent[] = [];
    const approvalHandler = vi.fn(async () => true);
    const executor = new ToolExecutor(registry, {
      policyEngine,
      approvalHandler,
      onPolicyEvent: (event) => {
        events.push(event);
        throw new Error("audit listener failed");
      },
    });

    const result = await executor.execute(call);

    expect(JSON.parse(result.content)).toEqual({ ok: true, data: { created: "20:00" } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(approvalHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: call.id,
        toolName: call.name,
        argumentsJson: call.argumentsJson,
        signal: expect.any(AbortSignal),
      }),
    );
    expect(events).toEqual([
      {
        type: "policy_checked",
        toolCallId: call.id,
        toolName: call.name,
        decision: "approval_required",
        reasonCode: "POLICY_APPROVAL_REQUIRED",
      },
      {
        type: "tool_approval_resolved",
        toolCallId: call.id,
        toolName: call.name,
        outcome: "approved",
      },
      {
        type: "tool_write_state",
        toolCallId: "write_1",
        toolName: "createReminder",
        state: "confirmed",
      },
    ]);
    expect(JSON.stringify(events)).not.toContain(call.argumentsJson);
  });

  it("does not execute after refusal or approval service failure", async () => {
    const { registry, policyEngine, execute } = setup();
    const denied = new ToolExecutor(registry, {
      policyEngine,
      approvalHandler: async () => false,
    });
    const unavailable = new ToolExecutor(registry, {
      policyEngine,
      approvalHandler: async () => {
        throw new Error("service unavailable");
      },
    });

    expect(JSON.parse((await denied.execute(call)).content).error.code).toBe(
      "POLICY_APPROVAL_DENIED",
    );
    expect(JSON.parse((await unavailable.execute(call)).content).error.code).toBe(
      "POLICY_APPROVAL_UNAVAILABLE",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects invalid write arguments before asking for approval", async () => {
    const { registry, policyEngine, execute } = setup();
    const approvalHandler = vi.fn(async () => true);
    const executor = new ToolExecutor(registry, { policyEngine, approvalHandler });

    const result = await executor.execute({ ...call, argumentsJson: '{"time":123}' });

    expect(JSON.parse(result.content)).toMatchObject({
      ok: false,
      error: { code: "INVALID_ARGUMENTS" },
    });
    expect(approvalHandler).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("times out while waiting for approval without executing the tool", async () => {
    const { registry, policyEngine, execute } = setup();
    const executor = new ToolExecutor(registry, {
      policyEngine,
      approvalHandler: () => new Promise<boolean>(() => {}),
      approvalTimeoutMs: 10,
    });

    const result = await executor.execute(call);

    expect(JSON.parse(result.content).error.code).toBe("POLICY_APPROVAL_TIMEOUT");
    expect(execute).not.toHaveBeenCalled();
  });

  it("cancels while approval is pending", async () => {
    const { registry, policyEngine, execute } = setup();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const controller = new AbortController();
    const executor = new ToolExecutor(registry, {
      policyEngine,
      approvalHandler: () => {
        markStarted();
        return new Promise<boolean>(() => {});
      },
    });

    const pending = executor.execute(call, { signal: controller.signal });
    await started;
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(RunCancelledError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("offers a write tool to the model when the runtime has an approval handler", async () => {
    const { registry, policyEngine, execute } = setup();
    const events: AgentTraceEvent[] = [];
    const offered: ToolSpec[][] = [];
    let calls = 0;
    const provider: LLMProvider = {
      async generate(_messages, tools): Promise<ModelResponse> {
        offered.push(tools);
        return calls++ === 0
          ? { type: "tool_calls", calls: [call] }
          : { type: "final", content: "提醒已创建" };
      },
    };
    const runtime = new AgentRuntime(provider, registry, {
      policyEngine,
      approvalHandler: async () => true,
      onEvent: (event) => events.push(event),
    });

    const result = await runtime.run("晚上八点提醒我");

    expect(offered[0].map((tool) => tool.name)).toEqual(["createReminder"]);
    expect(result.status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_approval_resolved", outcome: "approved" }),
    );
  });
});
