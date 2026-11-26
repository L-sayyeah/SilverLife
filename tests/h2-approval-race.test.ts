import { describe, expect, it } from "vitest";

import Type from "typebox";

import { PolicyEngine } from "../src/policy/engine.ts";

import type { ToolApprovalHandler, PolicyAuditEvent } from "../src/policy/approval.ts";

import { ToolRegistry, defineTool } from "../src/tools/registry.ts";

import { ToolExecutor } from "../src/tools/executor.ts";

import { RunCancelledError } from "../src/agent/abort.ts";

const reminderCall = {
  id: "call_001",
  name: "createReminder",
  argumentsJson: '{"time":"20:00"}',
};

function createFixture(
  approvalHandler: ToolApprovalHandler,
  options: {
    timeoutMs?: number;
    enabled?: boolean;
  } = {},
) {
  const registry = new ToolRegistry();

  let executionCount = 0;

  registry.register(
    defineTool({
      name: "createReminder",
      description: "演示创建提醒",
      parameters: Type.Object({
        time: Type.String(),
      }),
      execute: async ({ time }) => {
        executionCount++;

        return {
          created: true,
          time,
        };
      },
    }),
  );

  const policyEngine = new PolicyEngine([
    {
      toolName: "createReminder",
      effect: "write",
      enabled: options.enabled ?? true,
    },
  ]);

  const events: PolicyAuditEvent[] = [];

  const executor = new ToolExecutor(registry, {
    policyEngine,
    approvalHandler,
    approvalTimeoutMs: options.timeoutMs ?? 1000,
    onPolicyEvent: (event) => {
      events.push(event);
    },
  });

  return {
    executor,
    events,
    getExecutionCount: () => executionCount,
  };
}

// 构造可由测试控制完成时间的 Promise
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;

  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

describe("H2.5 Approval Race Tests", () => {
  it("RACE-01: cancellation blocks a late approval", async () => {
    const controller = new AbortController();

    const approvalStarted = deferred<void>();
    const approvalDecision = deferred<boolean>();

    const fixture = createFixture(async () => {
      approvalStarted.resolve();

      return approvalDecision.promise;
    });

    const pending = fixture.executor.execute(reminderCall, { signal: controller.signal });

    // 确保已经进入审批阶段
    await approvalStarted.promise;

    // 此时用户取消整个 Agent Run
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(RunCancelledError);

    // 模拟 UI 在取消后才提交确认
    approvalDecision.resolve(true);

    await Promise.resolve();

    // 不得执行已经取消的工具
    expect(fixture.getExecutionCount()).toBe(0);
  });

  it("RACE-02: late approval after timeout is ineffective", async () => {
    const approvalDecision = deferred<boolean>();

    const fixture = createFixture(async () => approvalDecision.promise, { timeoutMs: 50 });

    const result = await fixture.executor.execute(reminderCall);

    const payload = JSON.parse(result.content);

    expect(payload.error.code).toBe("POLICY_APPROVAL_TIMEOUT");

    expect(fixture.getExecutionCount()).toBe(0);

    // 审批超时后才返回 true
    approvalDecision.resolve(true);

    await Promise.resolve();

    expect(fixture.getExecutionCount()).toBe(0);
  });

  it("RACE-03: approval is never reused for another invocation", async () => {
    let approvalCount = 0;

    const fixture = createFixture(async () => {
      approvalCount++;

      // 用户只同意第一项操作
      return approvalCount === 1;
    });

    const first = await fixture.executor.execute(reminderCall);

    const second = await fixture.executor.execute({
      ...reminderCall,
      id: "call_002",
    });

    expect(JSON.parse(first.content).ok).toBe(true);

    expect(JSON.parse(second.content).error.code).toBe("POLICY_APPROVAL_DENIED");

    // 每次 ToolCall 都重新请求授权
    expect(approvalCount).toBe(2);

    // 只有第一次操作被执行
    expect(fixture.getExecutionCount()).toBe(1);
  });

  it("RACE-04: approval handler failure must fail closed", async () => {
    const fixture = createFixture(async () => {
      throw new Error("Approval UI unavailable");
    });

    const result = await fixture.executor.execute(reminderCall);

    const payload = JSON.parse(result.content);

    expect(payload.error.code).toBe("POLICY_APPROVAL_UNAVAILABLE");

    expect(fixture.getExecutionCount()).toBe(0);
  });

  it("RACE-05: disabled tools cannot be approved", async () => {
    let approvalCount = 0;

    const fixture = createFixture(
      async () => {
        approvalCount++;
        return true;
      },
      { enabled: false },
    );

    const result = await fixture.executor.execute(reminderCall);

    const payload = JSON.parse(result.content);

    expect(payload.error.code).toBe("POLICY_TOOL_DISABLED");

    // 连审批都不应该发起
    expect(approvalCount).toBe(0);
    expect(fixture.getExecutionCount()).toBe(0);
  });

  it("RACE-06: cancellation immediately after approval blocks execution", async () => {
    const controller = new AbortController();

    const fixture = createFixture(async () => {
      // 模拟审批完成前用户恰好取消
      controller.abort();

      return true;
    });

    await expect(
      fixture.executor.execute(reminderCall, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(RunCancelledError);

    expect(fixture.getExecutionCount()).toBe(0);
  });

  it("RACE-07: approved calls produce trace events", async () => {
    const fixture = createFixture(async () => true);

    const result = await fixture.executor.execute(reminderCall);

    expect(JSON.parse(result.content).ok).toBe(true);

    expect(fixture.events).toContainEqual({
      type: "policy_checked",
      toolCallId: reminderCall.id,
      toolName: reminderCall.name,
      decision: "approval_required",
      reasonCode: "POLICY_APPROVAL_REQUIRED",
    });

    expect(fixture.events).toContainEqual({
      type: "tool_approval_resolved",
      toolCallId: reminderCall.id,
      toolName: reminderCall.name,
      outcome: "approved",
    });
  });

  it("RACE-08: execution failure is not automatically retried", async () => {
    const registry = new ToolRegistry();

    let attempts = 0;

    registry.register(
      defineTool({
        name: "createReminder",
        description: "模拟执行失败的提醒工具",
        parameters: Type.Object({
          time: Type.String(),
        }),
        execute: async () => {
          attempts++;
          throw new Error("External service failed");
        },
      }),
    );

    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([
        {
          toolName: "createReminder",
          effect: "write",
        },
      ]),
      approvalHandler: async () => true,
    });

    const result = await executor.execute(reminderCall);
    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("EXECUTION_FAILED");

    // Executor 对该次调用只尝试一次
    expect(attempts).toBe(1);
  });
});
