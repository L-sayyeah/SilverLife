export type ToolEffect = "read" | "write";

// 工具策略规则
export interface ToolPolicyRule {
  toolName: string;
  effect: ToolEffect;
  enabled?: boolean;
}

// 拒绝码
export type PolicyDenyCode =
  "POLICY_UNDECLARED_TOOL" | "POLICY_TOOL_DISABLED" | "POLICY_APPROVAL_REQUIRED";

// 策略决策
export type PolicyDecision =
  | {
      allowed: true;
    }
  | {
      allowed: false;
      code: PolicyDenyCode;
      message: string;
    };
