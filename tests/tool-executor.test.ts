import { describe, expect, it, vi } from "vitest";
import Type from "typebox";

import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolRegistry, ToolExecutionError, defineTool } from "../src/tools/registry.ts";

import { ToolExecutor } from "../src/tools/executor.ts";
import { ToolWriteGuard } from "../src/tools/write-guard.ts";
import { searchRecipesTool } from "../src/tools/recipes.ts";

function createExecutor() {
  const registry = new ToolRegistry();
  registry.register(searchRecipesTool);

  return new ToolExecutor(registry, {
    policyEngine: new PolicyEngine([{ toolName: "searchRecipes", effect: "read" }]),
  });
}

describe("TypeBox Tool System", () => {
  it.each([
    ["read", false, "POLICY_TOOL_DISABLED"],
    ["write", true, "POLICY_APPROVAL_UNAVAILABLE"],
  ] as const)("blocks policy-rejected tools before execution", async (effect, enabled, code) => {
    const execute = vi.fn(async () => "executed");
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "testTool",
        description: "A test tool",
        parameters: Type.Object({}),
        execute,
      }),
    );
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([{ toolName: "testTool", effect, enabled }]),
    });

    const result = await executor.execute({
      id: "call_blocked",
      name: "testTool",
      argumentsJson: "{}",
    });

    expect(JSON.parse(result.content)).toMatchObject({ ok: false, error: { code } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("executes valid tool calls", async () => {
    const executor = createExecutor();

    const result = await executor.execute({
      id: "call_001",
      name: "searchRecipes",
      argumentsJson: JSON.stringify({
        ingredients: ["番茄", "鸡蛋"],
      }),
    });

    expect(result.role).toBe("tool");
    expect(result.toolCallId).toBe("call_001");

    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(true);
    expect(payload.data.total).toBe(1);
    expect(payload.data.recipes[0].name).toBe("番茄炒蛋");
  });

  it("rejects unknown tools", async () => {
    const result = await createExecutor().execute({
      id: "call_002",
      name: "deleteDatabase",
      argumentsJson: "{}",
    });

    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("TOOL_NOT_FOUND");
  });

  it("rejects invalid JSON", async () => {
    const result = await createExecutor().execute({
      id: "call_003",
      name: "searchRecipes",
      argumentsJson: "{invalid",
    });

    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("INVALID_JSON");
  });

  it("rejects invalid argument types", async () => {
    const result = await createExecutor().execute({
      id: "call_004",
      name: "searchRecipes",
      argumentsJson: JSON.stringify({
        ingredients: 123,
      }),
    });

    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("INVALID_ARGUMENTS");
  });

  it("rejects unexpected properties", async () => {
    const result = await createExecutor().execute({
      id: "call_005",
      name: "searchRecipes",
      argumentsJson: JSON.stringify({
        ingredients: ["番茄"],
        unexpected: true,
      }),
    });

    const payload = JSON.parse(result.content);

    expect(payload.error.code).toBe("INVALID_ARGUMENTS");
  });

  it("does not execute a tool with invalid input", async () => {
    const execute = vi.fn(async () => "executed");

    const tool = defineTool({
      name: "testTool",
      description: "A test tool",
      parameters: Type.Object({
        value: Type.Number(),
      }),
      execute,
    });

    const registry = new ToolRegistry();
    registry.register(tool);

    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([{ toolName: "testTool", effect: "read" }]),
    });

    await executor.execute({
      id: "call_006",
      name: "testTool",
      argumentsJson: JSON.stringify({
        value: "not-a-number",
      }),
    });

    expect(execute).not.toHaveBeenCalled();
  });

  it("handles tool execution failures", async () => {
    const tool = defineTool({
      name: "failingTool",
      description: "A tool that throws",
      parameters: Type.Object({}),
      execute: async () => {
        throw new Error("Internal secret error");
      },
    });

    const registry = new ToolRegistry();
    registry.register(tool);

    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([{ toolName: "failingTool", effect: "read" }]),
    });

    const result = await executor.execute({
      id: "call_007",
      name: "failingTool",
      argumentsJson: "{}",
    });

    const payload = JSON.parse(result.content);

    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("EXECUTION_FAILED");
    expect(result.content).not.toContain("Internal secret error");
  });

  it("rejects duplicate tool registration", () => {
    const registry = new ToolRegistry();

    registry.register(searchRecipesTool);

    expect(() => {
      registry.register(searchRecipesTool);
    }).toThrow("Duplicate tool");
  });

  it("releases the write guard when the tool proves no side effect happened", async () => {
    const guard = new ToolWriteGuard();
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "writeTool",
        description: "A write tool that rejects before writing",
        parameters: Type.Object({}),
        execute: async () => {
          throw new ToolExecutionError("NOT_FOUND", "nothing was written", "not_started");
        },
      }),
    );
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([{ toolName: "writeTool", effect: "write" }]),
      approvalHandler: async () => true,
      writeGuard: guard,
    });

    const first = await executor.execute({
      id: "call_write_1",
      name: "writeTool",
      argumentsJson: "{}",
    });
    expect(JSON.parse(first.content)).toMatchObject({
      ok: false,
      executionStatus: "not_started",
      error: { code: "NOT_FOUND" },
    });

    // 同一请求不应因为一次“确定没有写入”的失败而被永久拦截。
    const second = await executor.execute({
      id: "call_write_2",
      name: "writeTool",
      argumentsJson: "{}",
    });
    expect(JSON.parse(second.content)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
  });

  it("keeps the write guard for an outcome whose side effect is unknown", async () => {
    const guard = new ToolWriteGuard();
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "writeTool",
        description: "A write tool that fails unexpectedly",
        parameters: Type.Object({}),
        execute: async () => {
          throw new Error("crashed after sending");
        },
      }),
    );
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([{ toolName: "writeTool", effect: "write" }]),
      approvalHandler: async () => true,
      writeGuard: guard,
    });

    const first = await executor.execute({
      id: "call_write_3",
      name: "writeTool",
      argumentsJson: "{}",
    });
    expect(JSON.parse(first.content)).toMatchObject({ executionStatus: "unknown" });

    const second = await executor.execute({
      id: "call_write_4",
      name: "writeTool",
      argumentsJson: "{}",
    });
    expect(JSON.parse(second.content).error.code).toBe("TOOL_WRITE_OUTCOME_UNKNOWN");
  });
});
