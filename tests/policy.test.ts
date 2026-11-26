import { describe, expect, it } from "vitest";
import Type from "typebox";

import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";

describe("Policy Engine", () => {
  it("allows explicitly declared read tools", () => {
    const policy = new PolicyEngine([
      {
        toolName: "searchRecipes",
        effect: "read",
      },
    ]);

    expect(policy.evaluate("searchRecipes")).toEqual({ allowed: true });
  });

  it("denies undeclared tools", () => {
    const policy = new PolicyEngine([]);

    const decision = policy.evaluate("unknownTool");

    expect(decision).toMatchObject({
      allowed: false,
      code: "POLICY_UNDECLARED_TOOL",
    });
  });

  it("denies write tools without approval", () => {
    const policy = new PolicyEngine([
      {
        toolName: "createReminder",
        effect: "write",
      },
    ]);

    expect(policy.evaluate("createReminder")).toMatchObject({
      allowed: false,
      code: "POLICY_APPROVAL_REQUIRED",
    });
  });

  it("denies disabled tools", () => {
    const policy = new PolicyEngine([
      {
        toolName: "searchRecipes",
        effect: "read",
        enabled: false,
      },
    ]);

    expect(policy.evaluate("searchRecipes")).toMatchObject({
      allowed: false,
      code: "POLICY_TOOL_DISABLED",
    });
  });

  it("rejects duplicate policy definitions", () => {
    expect(
      () =>
        new PolicyEngine([
          { toolName: "searchRecipes", effect: "read" },
          { toolName: "searchRecipes", effect: "write" },
        ]),
    ).toThrow("Duplicate policy rule");
  });
});

describe("ToolExecutor policy enforcement", () => {
  function setup(allowRead: boolean) {
    const registry = new ToolRegistry();

    let executionCount = 0;

    registry.register(
      defineTool({
        name: "searchRecipes",
        description: "查找菜谱",
        parameters: Type.Object({}),
        execute: async () => {
          executionCount++;
          return { recipes: ["番茄炒蛋"] };
        },
      }),
    );

    const policy = new PolicyEngine(
      allowRead
        ? [
            {
              toolName: "searchRecipes",
              effect: "read",
            },
          ]
        : [],
    );

    const executor = new ToolExecutor(registry, {
      policyEngine: policy,
    });

    return {
      executor,
      getExecutionCount: () => executionCount,
    };
  }

  it("executes an allowed tool", async () => {
    const { executor, getExecutionCount } = setup(true);

    const result = await executor.execute({
      id: "call_001",
      name: "searchRecipes",
      argumentsJson: "{}",
    });

    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(true);
    expect(getExecutionCount()).toBe(1);
  });

  it("blocks execution of an undeclared tool", async () => {
    const { executor, getExecutionCount } = setup(false);

    const result = await executor.execute({
      id: "call_002",
      name: "searchRecipes",
      argumentsJson: "{}",
    });

    const payload = JSON.parse(result.content);

    expect(payload).toMatchObject({
      ok: false,
      error: {
        code: "POLICY_UNDECLARED_TOOL",
      },
    });

    // 最重要：业务函数确实没有被执行
    expect(getExecutionCount()).toBe(0);

    // ToolCall 和 ToolResult ID 保持一致
    expect(result.toolCallId).toBe("call_002");
  });

  it("denies registered write tools before execution", async () => {
    const registry = new ToolRegistry();
    let executionCount = 0;

    registry.register(
      defineTool({
        name: "createReminder",
        description: "创建提醒",
        parameters: Type.Object({
          time: Type.String(),
        }),
        execute: async () => {
          executionCount++;
          return { created: true };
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
    });

    const result = await executor.execute({
      id: "call_003",
      name: "createReminder",
      argumentsJson: '{"time":"20:00"}',
    });

    const payload = JSON.parse(result.content);

    expect(payload.error.code).toBe("POLICY_APPROVAL_UNAVAILABLE");

    expect(executionCount).toBe(0);
  });
});
