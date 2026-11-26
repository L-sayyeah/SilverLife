import { describe, it, expect, vi } from "vitest";
import Type from "typebox";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import type { DeferredApprovalHandler } from "../src/policy/approval.ts";
function fixture(handler: DeferredApprovalHandler, flag = true, timeout = 1000) {
  const invoke = vi.fn(() => ({ saved: true }));
  const r = new ToolRegistry();
  r.register({
    ...defineTool({
      name: "savePlan",
      description: "save",
      parameters: Type.Object({ title: Type.String() }, { additionalProperties: false }),
      execute: invoke,
    }),
    deferredConfirmation: flag,
  });
  const approval = vi.fn(async () => true);
  const executor = new ToolExecutor(r, {
    policyEngine: new PolicyEngine([{ toolName: "savePlan", effect: "write" }]),
    deferredApproval: handler,
    approvalHandler: approval,
    timeoutMs: timeout,
  });
  return { executor, invoke, approval };
}
const call = { id: "call", name: "savePlan", argumentsJson: '{"title":"park"}' };
describe("B1 deferred approval boundary", () => {
  it("pairs a pending result without invoking the write or bool approval", async () => {
    const f = fixture(async () => ({ actionId: "action-id", version: 1 }));
    const result = await f.executor.execute(call);
    expect(result.toolCallId).toBe("call");
    expect(JSON.parse(result.content).data.status).toBe("pending_confirmation");
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.approval).not.toHaveBeenCalled();
  });
  it("validates parameters before creating any draft", async () => {
    const draft = vi.fn(async () => ({ actionId: "id", version: 1 }));
    const f = fixture(draft);
    expect(
      JSON.parse(
        (await f.executor.execute({ ...call, argumentsJson: '{"approved":true}' })).content,
      ).error.code,
    ).toBe("INVALID_ARGUMENTS");
    expect(draft).not.toHaveBeenCalled();
  });
  it("only defers tools explicitly enabled by the trusted host", async () => {
    const draft = vi.fn(async () => ({ actionId: "id", version: 1 }));
    const f = fixture(draft, false);
    expect(JSON.parse((await f.executor.execute(call)).content).ok).toBe(true);
    expect(f.invoke).toHaveBeenCalledOnce();
    expect(draft).not.toHaveBeenCalled();
  });
  it("bounds a draft provider that ignores cancellation", async () => {
    const f = fixture(async () => new Promise(() => {}), true, 10);
    expect(JSON.parse((await f.executor.execute(call)).content).error.code).toBe(
      "DEFERRED_APPROVAL_TIMEOUT",
    );
    expect(f.invoke).not.toHaveBeenCalled();
  });
  it("cancellation never invokes the write", async () => {
    const controller = new AbortController();
    const f = fixture(async () => {
      controller.abort();
      return { actionId: "id", version: 1 };
    });
    await expect(f.executor.execute(call, { signal: controller.signal })).rejects.toThrow();
    expect(f.invoke).not.toHaveBeenCalled();
  });
});
