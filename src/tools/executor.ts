// src/tools/executor.ts

import { Compile } from "typebox/compile";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";

import type { AgentMessage, ToolCall } from "../agent/types.js";

import { RunCancelledError, raceWithAbort } from "../agent/abort.js";

import {
  ToolRegistry,
  ToolExecutionError,
  type ToolOutcome,
  type ToolExecutionContext,
} from "./registry.js";

import { PolicyEngine } from "../policy/engine.ts";

import type {
  ToolApprovalHandler,
  DeferredApprovalHandler,
  PolicyAuditEvent,
  ApprovalOutcome,
} from "../policy/approval.ts";
import type { ToolResultCache } from "./result-cache.ts";
import { ToolWriteGuard, type WriteLease } from "./write-guard.ts";

type ToolMessage = Extract<AgentMessage, { role: "tool" }>;

export interface ToolExecutorContext extends ToolExecutionContext {
  /** 调用方补充关联信息；观察者异常不能改变权限或执行结果。 */
  onPolicyEvent?: (event: PolicyAuditEvent) => void;
  resultCache?: ToolResultCache;
  onCacheHit?: () => void;
  writeGuard?: ToolWriteGuard;
}

export interface ToolExecutorOptions {
  timeoutMs?: number;
  resultBudget?: ToolResultBudget;
  policyEngine?: PolicyEngine;
  writeGuard?: ToolWriteGuard;

  approvalHandler?: ToolApprovalHandler;
  deferredApproval?: DeferredApprovalHandler;
  approvalTimeoutMs?: number;
  onPolicyEvent?: (event: PolicyAuditEvent) => void;
}

export interface ToolResultBudget {
  maxOutputChars: number;
}

export const MIN_TOOL_RESULT_CHARS = 256;

export class ToolExecutor {
  private readonly timeoutMs: number;
  private readonly maxOutputChars: number;
  private readonly policyEngine: PolicyEngine;
  private readonly writeGuard: ToolWriteGuard;

  private readonly approvalHandler: ToolApprovalHandler | undefined;
  private readonly deferredApproval: DeferredApprovalHandler | undefined;
  private readonly approvalTimeoutMs: number;
  private readonly onPolicyEvent: ((event: PolicyAuditEvent) => void) | undefined;

  constructor(
    private readonly registry: ToolRegistry,
    options: ToolExecutorOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.maxOutputChars =
      options.resultBudget?.maxOutputChars ?? DEFAULT_CONTENT_LIMITS.toolResultChars;
    this.policyEngine = options.policyEngine ?? new PolicyEngine([]);
    this.writeGuard = options.writeGuard ?? new ToolWriteGuard();
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error("Tool timeout must be a positive integer");
    }
    this.requireOutputBudget(this.maxOutputChars);
    this.approvalHandler = options.approvalHandler;
    this.deferredApproval = options.deferredApproval;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this.onPolicyEvent = options.onPolicyEvent;

    if (!Number.isInteger(this.approvalTimeoutMs) || this.approvalTimeoutMs < 1) {
      throw new Error("approvalTimeoutMs must be a positive integer");
    }
  }

  private requireOutputBudget(maxOutputChars: number): void {
    if (!Number.isInteger(maxOutputChars) || maxOutputChars < MIN_TOOL_RESULT_CHARS) {
      throw new Error(`Tool result budget must be at least ${MIN_TOOL_RESULT_CHARS} characters`);
    }
  }

  private audit(event: PolicyAuditEvent, context: ToolExecutorContext): void {
    for (const observer of [this.onPolicyEvent, context.onPolicyEvent]) {
      try {
        observer?.(structuredClone(event));
      } catch {
        // 审计事件的观察者异常不能修改执行结果
      }
    }
  }

  private async requestApproval(
    call: ToolCall,
    context: ToolExecutionContext,
  ): Promise<ApprovalOutcome> {
    // 没有可信 UI 时，拒绝执行
    if (!this.approvalHandler) {
      return "unavailable";
    }

    if (context.signal?.aborted) {
      throw new RunCancelledError();
    }

    const timeoutSignal = AbortSignal.timeout(this.approvalTimeoutMs);

    const approvalSignal = context.signal
      ? AbortSignal.any([context.signal, timeoutSignal])
      : timeoutSignal;

    try {
      const approved = await raceWithAbort(
        Promise.resolve().then(() => {
          if (approvalSignal.aborted) {
            return false;
          }

          return this.approvalHandler!(
            Object.freeze({
              toolCallId: call.id,
              toolName: call.name,
              argumentsJson: call.argumentsJson,
              signal: approvalSignal,
            }),
          );
        }),
        approvalSignal,
      );

      if (context.signal?.aborted) {
        throw new RunCancelledError();
      }

      if (timeoutSignal.aborted) {
        return "timeout";
      }

      // 必须明确返回 true 才算批准
      return approved === true ? "approved" : "denied";
    } catch {
      // 主动取消具有最高优先级
      if (context.signal?.aborted) {
        throw new RunCancelledError();
      }

      if (timeoutSignal.aborted) {
        return "timeout";
      }

      // 审批服务异常时，默认拒绝
      return "unavailable";
    }
  }

  async execute(
    call: ToolCall,
    context: ToolExecutorContext = {},
    budget?: ToolResultBudget,
  ): Promise<ToolMessage> {
    // 审批期间外部代码修改原始 ToolCall，不能改变此次授权和结果关联。
    call = Object.freeze({ ...call });
    context = { ...context };
    const maxOutputChars = Math.min(
      this.maxOutputChars,
      budget?.maxOutputChars ?? this.maxOutputChars,
    );
    this.requireOutputBudget(maxOutputChars);

    if (context.signal?.aborted) {
      throw new RunCancelledError();
    }

    // 1. 查找工具
    const tool = this.registry.get(call.name);

    if (!tool) {
      return this.createResult(
        call,
        {
          ok: false,
          error: {
            code: "TOOL_NOT_FOUND",
            message: `Unknown tool: ${call.name}`,
          },
        },
        maxOutputChars,
      );
    }

    const decision = this.policyEngine.evaluate(call.name);
    this.audit(
      {
        type: "policy_checked",
        toolCallId: call.id,
        toolName: call.name,
        decision: decision.allowed
          ? "allow"
          : decision.code === "POLICY_APPROVAL_REQUIRED"
            ? "approval_required"
            : "deny",
        ...(!decision.allowed ? { reasonCode: decision.code } : {}),
      },
      context,
    );

    if (!decision.allowed && decision.code !== "POLICY_APPROVAL_REQUIRED") {
      return this.createResult(
        call,
        { ok: false, error: { code: decision.code, message: decision.message } },
        maxOutputChars,
      );
    }

    // 2. 解析参数
    let args: unknown;

    try {
      args = JSON.parse(call.argumentsJson);
    } catch {
      return this.createResult(
        call,
        {
          ok: false,
          error: {
            code: "INVALID_JSON",
            message: "Tool arguments are not valid JSON",
          },
        },
        maxOutputChars,
      );
    }

    const cache = decision.allowed && tool.resultCache ? context.resultCache : undefined;
    // Executor 是所有 RegisteredTool 的校验入口，不能依赖实现自觉调用 defineTool。
    {
      let validator;
      try {
        validator = Compile(structuredClone(tool.parameters));
      } catch {
        return this.createResult(
          call,
          {
            ok: false,
            error: { code: "INVALID_TOOL_SCHEMA", message: "Tool schema could not be validated" },
          },
          maxOutputChars,
        );
      }
      if (!validator.Check(args)) {
        return this.createResult(
          call,
          {
            ok: false,
            error: {
              code: "INVALID_ARGUMENTS",
              message: "Tool arguments failed validation.",
              details: validator
                .Errors(args)
                .slice(0, 3)
                .map((error) => ({
                  path: error.instancePath || "/",
                  message: error.message,
                })),
            },
          },
          maxOutputChars,
        );
      }
    }

    if (
      !decision.allowed &&
      tool.deferredConfirmation &&
      this.deferredApproval &&
      !context.actionId
    ) {
      const deferTimeout = AbortSignal.timeout(this.timeoutMs);
      const deferSignal = context.signal
        ? AbortSignal.any([context.signal, deferTimeout])
        : deferTimeout;
      try {
        const draft = await raceWithAbort(
          this.deferredApproval(
            Object.freeze({
              toolCallId: call.id,
              toolName: call.name,
              argumentsJson: call.argumentsJson,
              signal: deferSignal,
            }),
          ),
          deferSignal,
        );
        if (
          !draft ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(draft.actionId) ||
          !Number.isSafeInteger(draft.version) ||
          draft.version < 1
        )
          throw new Error("Invalid deferred approval");
        this.audit(
          {
            type: "tool_write_state",
            toolCallId: call.id,
            toolName: call.name,
            state: "not_started",
          },
          context,
        );
        return this.createResult(
          call,
          {
            ok: true,
            data: {
              status: "pending_confirmation",
              actionId: draft.actionId,
              version: draft.version,
              notice: "尚未执行，请在卡片中明确确认。",
            },
          },
          maxOutputChars,
        );
      } catch (error) {
        if (context.signal?.aborted) throw new RunCancelledError();
        return this.createResult(
          call,
          {
            ok: false,
            error: {
              code: deferTimeout.aborted
                ? "DEFERRED_APPROVAL_TIMEOUT"
                : error instanceof ToolExecutionError
                  ? error.code
                  : "DEFERRED_APPROVAL_FAILED",
              message: "未创建确认草稿，请核对输入或存储连接。",
            },
          },
          maxOutputChars,
        );
      }
    }

    const isWrite = !decision.allowed;
    const guard = context.writeGuard ?? this.writeGuard;
    let lease: WriteLease | undefined;
    if (isWrite) {
      const reservation = guard.reserve(call.name, args);
      if ("error" in reservation) {
        return this.createResult(
          call,
          {
            ok: false,
            error: {
              code: reservation.error,
              message: "Write is blocked; reconcile the prior operation before another attempt",
            },
            executionStatus: "not_started",
            retryable: false,
          },
          maxOutputChars,
        );
      }
      lease = reservation.lease;
    }
    let invoked = false;
    let confirmed = false;
    try {
      if (!decision.allowed) {
        const approval = await this.requestApproval(call, context);
        this.audit(
          {
            type: "tool_approval_resolved",
            toolCallId: call.id,
            toolName: call.name,
            outcome: approval,
          },
          context,
        );

        if (approval !== "approved") {
          const code =
            approval === "denied"
              ? "POLICY_APPROVAL_DENIED"
              : approval === "timeout"
                ? "POLICY_APPROVAL_TIMEOUT"
                : "POLICY_APPROVAL_UNAVAILABLE";
          return this.createResult(
            call,
            { ok: false, error: { code, message: "Tool execution was not approved" } },
            maxOutputChars,
          );
        }
      }

      if (context.signal?.aborted) {
        throw new RunCancelledError();
      }

      const reused = cache?.get(tool, args);
      if (reused) {
        try {
          context.onCacheHit?.();
        } catch {
          /* 观察者不影响结果。 */
        }
        if (context.signal?.aborted) throw new RunCancelledError();
        return this.createResult(call, reused, maxOutputChars);
      }

      // 为单次工具调用创建独立超时信号。
      const timeoutController = new AbortController();

      const timer = setTimeout(() => {
        timeoutController.abort();
      }, this.timeoutMs);

      // 将用户取消信号与工具超时信号合并
      const signal = context.signal
        ? AbortSignal.any([context.signal, timeoutController.signal])
        : timeoutController.signal;

      try {
        // invoke 内部再次校验参数，并把 signal 传递给业务工具。
        if (context.signal?.aborted) {
          throw new RunCancelledError();
        }
        if (timeoutController.signal.aborted) {
          return this.timeoutResult(call, maxOutputChars);
        }
        // 业务函数只能修改本次参数副本，不会污染审批快照或只读缓存键。
        invoked = true;
        const outcome = await raceWithAbort(
          tool.invoke(structuredClone(args), {
            signal,
            ...(context.actionId
              ? { actionId: context.actionId, actionVersion: context.actionVersion }
              : {}),
          }),
          signal,
        );

        // 处理完成和取消信号几乎同时发生的情况
        if (context.signal?.aborted) {
          throw new RunCancelledError();
        }

        if (timeoutController.signal.aborted) {
          return this.timeoutResult(call, maxOutputChars, isWrite);
        }

        const message = this.createResult(call, outcome, maxOutputChars, isWrite);
        // 工具显式声明未产生副作用时释放写守卫，其余失败保持 unknown。
        confirmed =
          outcome.ok === true
            ? JSON.parse(message.content).ok === true
            : outcome.executionStatus === "not_started";
        if (cache && outcome.ok && JSON.parse(message.content).ok === true)
          cache.set(tool, args, outcome);
        return message;
      } catch {
        // 用户取消优先于工具超时
        if (context.signal?.aborted) {
          throw new RunCancelledError();
        }

        if (timeoutController.signal.aborted) {
          return this.timeoutResult(call, maxOutputChars, isWrite);
        }

        return this.createResult(
          call,
          {
            ok: false,
            error: {
              code: "EXECUTION_FAILED",
              message: "Tool execution failed",
            },
          },
          maxOutputChars,
          isWrite,
        );
      } finally {
        clearTimeout(timer);
      }
    } finally {
      if (lease) {
        if (invoked && !confirmed) guard.markUnknown(lease);
        else guard.release(lease);
        this.audit(
          {
            type: "tool_write_state",
            toolCallId: call.id,
            toolName: call.name,
            state: !invoked ? "not_started" : confirmed ? "confirmed" : "unknown",
          },
          context,
        );
      }
    }
  }

  /** Runtime 完成 Host 控制工具后，仍使用同一结果预算和序列化规则。 */
  formatResult(call: ToolCall, outcome: ToolOutcome, budget?: ToolResultBudget): ToolMessage {
    const maxOutputChars = Math.min(
      this.maxOutputChars,
      budget?.maxOutputChars ?? this.maxOutputChars,
    );
    this.requireOutputBudget(maxOutputChars);
    return this.createResult(call, outcome, maxOutputChars);
  }

  private timeoutResult(
    call: ToolCall,
    maxOutputChars: number,
    writeInvocation = false,
  ): ToolMessage {
    return this.createResult(
      call,
      {
        ok: false,
        error: {
          code: "TOOL_TIMEOUT",
          message: "Tool execution timed out",
        },
      },
      maxOutputChars,
      writeInvocation,
    );
  }

  private createResult(
    call: ToolCall,
    outcome: ToolOutcome,
    maxOutputChars: number,
    writeInvocation = false,
  ): ToolMessage {
    let content: string;
    // 工具明确报告未开始时，不把结果标记为“执行状态未知”。
    const effectUnknown =
      writeInvocation &&
      (!("executionStatus" in outcome) || outcome.executionStatus !== "not_started");
    let uncertain = effectUnknown && outcome.ok !== true;

    try {
      content = JSON.stringify({
        ...outcome,
        ...(uncertain ? { executionStatus: "unknown", retryable: false } : {}),
      });
    } catch {
      uncertain = effectUnknown;
      content = JSON.stringify({
        ok: false,
        error: {
          code: "SERIALIZATION_FAILED",
          message: "Tool result could not be serialized",
        },
        ...(uncertain ? { executionStatus: "unknown", retryable: false } : {}),
      });
    }

    if (content.length > maxOutputChars) {
      uncertain ||= effectUnknown;
      const originalCode =
        !outcome.ok && /^[A-Z0-9_]{1,64}$/.test(outcome.error.code)
          ? outcome.error.code
          : undefined;
      let includeOriginalCode = true;
      const makeTruncated = (preview: string) =>
        JSON.stringify({
          ok: false,
          error: {
            code: "TOOL_RESULT_TRUNCATED",
            message: "Tool result exceeded output budget",
          },
          truncated: true,
          originalChars: content.length,
          ...(originalCode && includeOriginalCode ? { originalCode } : {}),
          preview,
          ...(uncertain ? { executionStatus: "unknown", retryable: false } : {}),
        });
      if (makeTruncated("").length > maxOutputChars) includeOriginalCode = false;

      let low = 0;
      let high = content.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (makeTruncated(content.slice(0, middle)).length <= maxOutputChars) {
          low = middle;
        } else {
          high = middle - 1;
        }
      }

      content = makeTruncated(content.slice(0, low));
      if (content.length > maxOutputChars) {
        throw new Error("Tool result budget cannot fit truncation metadata");
      }
    }

    return {
      role: "tool",
      toolCallId: call.id,
      name: call.name,
      content,
    };
  }
}
