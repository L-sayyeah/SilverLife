export interface ToolApprovalRequest {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly argumentsJson: string;

  // 取消本次审批等待的信号
  readonly signal: AbortSignal;
}

/**
 * 只允许可信应用层提供这个回调。
 *
 * true：用户明确同意本次操作
 * false：用户拒绝
 */

export type ToolApprovalHandler = (request: Readonly<ToolApprovalRequest>) => Promise<boolean>;

/** 独立的可信草稿入口；布尔审批处理器返回对象仍不能构成批准。 */
export type DeferredApprovalHandler = (request: Readonly<ToolApprovalRequest>) => Promise<{
  actionId: string;
  version: number;
}>;

export type ApprovalOutcome = "approved" | "denied" | "timeout" | "unavailable";

export type PolicyAuditEvent =
  | {
      type: "tool_write_state";
      toolCallId: string;
      toolName: string;
      state: "not_started" | "confirmed" | "unknown";
    }
  | {
      type: "policy_checked";
      toolCallId: string;
      toolName: string;
      decision: "allow" | "deny" | "approval_required";
      reasonCode?: string;
    }
  | {
      type: "tool_approval_resolved";
      toolCallId: string;
      toolName: string;
      outcome: ApprovalOutcome;
    };
