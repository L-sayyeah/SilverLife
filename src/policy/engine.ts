import type { ToolPolicyRule, PolicyDecision, PolicyDenyCode } from "./types.ts";

export class PolicyEngine {
  private readonly rules = new Map<string, ToolPolicyRule>();

  constructor(rules: readonly ToolPolicyRule[]) {
    for (const rule of rules) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(rule.toolName)) {
        throw new Error(`Invalid tool name: ${rule.toolName}`);
      }
      if (rule.effect !== "read" && rule.effect !== "write") {
        throw new Error(`Invalid tool effect: ${rule.toolName}`);
      }
      if (rule.enabled !== undefined && typeof rule.enabled !== "boolean") {
        throw new Error(`Invalid enabled flag: ${rule.toolName}`);
      }
      if (this.rules.has(rule.toolName)) {
        throw new Error(`Duplicate policy rule: ${rule.toolName}`);
      }
      this.rules.set(rule.toolName, { ...rule });
    }
  }

  evaluate(toolName: string): PolicyDecision {
    const rule = this.rules.get(toolName);

    // 1. 未登记：默认拒绝
    if (!rule) {
      return this.deny("POLICY_UNDECLARED_TOOL", `No policy registered for tool: ${toolName}`);
    }

    // 2. 已禁用：拒绝
    if (rule.enabled === false) {
      return this.deny("POLICY_TOOL_DISABLED", `Tool is disabled: ${toolName}`);
    }

    // 3. 涉及写操作：当前版本拒绝
    if (rule.effect === "write") {
      return this.deny("POLICY_APPROVAL_REQUIRED", `Tool requires explicit approval: ${toolName}`);
    }

    // 4. 明确登记、已启用的只读工具：允许
    return {
      allowed: true,
    };
  }

  private deny(code: PolicyDenyCode, message: string): PolicyDecision {
    return {
      allowed: false,
      code,
      message,
    };
  }
}
