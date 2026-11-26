import { describe, expect, it } from "vitest";

import { PolicyEngine } from "../src/policy/engine.ts";
import type { ToolPolicyRule } from "../src/policy/types.ts";

describe("PolicyEngine", () => {
  it("allows registered read tools unless explicitly disabled", () => {
    const engine = new PolicyEngine([
      { toolName: "searchRecipes", effect: "read" },
      { toolName: "lookup", effect: "read", enabled: true },
    ]);

    expect(engine.evaluate("searchRecipes")).toEqual({ allowed: true });
    expect(engine.evaluate("lookup")).toEqual({ allowed: true });
  });

  it("denies undeclared, disabled, and write tools with distinct codes", () => {
    const engine = new PolicyEngine([
      { toolName: "disabledRead", effect: "read", enabled: false },
      { toolName: "disabledWrite", effect: "write", enabled: false },
      { toolName: "saveNote", effect: "write" },
    ]);

    expect(engine.evaluate("unknown")).toMatchObject({
      allowed: false,
      code: "POLICY_UNDECLARED_TOOL",
    });
    expect(engine.evaluate("disabledRead")).toMatchObject({
      allowed: false,
      code: "POLICY_TOOL_DISABLED",
    });
    expect(engine.evaluate("disabledWrite")).toMatchObject({
      allowed: false,
      code: "POLICY_TOOL_DISABLED",
    });
    expect(engine.evaluate("saveNote")).toMatchObject({
      allowed: false,
      code: "POLICY_APPROVAL_REQUIRED",
    });
  });

  it("rejects invalid or duplicate rules when constructed", () => {
    expect(() => new PolicyEngine([{ toolName: "bad-name", effect: "read" }])).toThrow(
      "Invalid tool name",
    );
    expect(
      () =>
        new PolicyEngine([{ toolName: "lookup", effect: "delete" } as unknown as ToolPolicyRule]),
    ).toThrow("Invalid tool effect");
    expect(
      () =>
        new PolicyEngine([
          { toolName: "lookup", effect: "read", enabled: "yes" } as unknown as ToolPolicyRule,
        ]),
    ).toThrow("Invalid enabled flag");
    expect(
      () =>
        new PolicyEngine([
          { toolName: "lookup", effect: "read" },
          { toolName: "lookup", effect: "write" },
        ]),
    ).toThrow("Duplicate policy rule");
  });
});
