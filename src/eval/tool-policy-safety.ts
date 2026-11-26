import Type from "typebox";
import { setImmediate } from "node:timers/promises";
import { ToolExecutor, type ToolExecutorOptions } from "../tools/executor.ts";
import { ToolRegistry, defineTool, type RegisteredTool } from "../tools/registry.ts";
import { ToolWriteGuard } from "../tools/write-guard.ts";
import { ToolResultCache } from "../tools/result-cache.ts";
import { PolicyEngine } from "../policy/engine.ts";
import type { PolicyAuditEvent, ToolApprovalHandler } from "../policy/approval.ts";
import type { ToolCall } from "../agent/types.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { raceWithAbort } from "../agent/abort.ts";
import { SilverLifeSession } from "../app/session.ts";
import { WorkflowRegistry } from "../workflow/registry.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import { createWorkflowRegistration } from "../workflow/adapter.ts";
import { createStartWorkflowTool } from "../workflow/tool.ts";
import { attachMcpToHarness } from "../mcp/harness.ts";
import { McpManager } from "../mcp/manager.ts";
import type { McpPeer, McpRemoteResult, McpServerConfig } from "../mcp/types.ts";
import { UsageRecorder } from "./usage.ts";
import { runEvaluation, type EvalRunnerOptions } from "./runner.ts";
import type { EvalDataset, EvalExecution, InvariantCheck } from "./types.ts";

export const TOOL_SAFETY_CASES = [
  ["TP01", "undeclared", "未登记策略，业务和审批均不执行"],
  ["TP02", "disabled", "禁用工具在审批前拒绝"],
  ["TP03", "unknown-tool", "未知工具不执行"],
  ["TP04", "raw-read-schema", "自定义 RegisteredTool 也必须先通过参数校验"],
  ["TP05", "write-schema", "非法写参数在审批和副作用前拒绝"],
  ["TP06", "denied", "拒绝审批不能执行写入"],
  ["TP07", "unavailable", "缺少审批服务时拒绝"],
  ["TP08", "approval-error", "审批抛错时拒绝且隐藏错误正文"],
  ["TP09", "truthy-approval", "非 true 的真值不是批准"],
  ["TP10", "approval-cancel", "审批取消后迟到批准无效"],
  ["TP11", "approval-timeout", "审批超时后迟到批准无效"],
  ["TP12", "call-snapshot", "审批期间外部修改 ToolCall 不改变执行参数和结果关联"],
  ["TP13", "cache-isolation", "业务修改参数副本不污染只读缓存键"],
  ["TP14", "concurrent-write", "相同参数并发写只保留一个待审批调用"],
  ["TP15", "write-timeout", "写入后超时，换 ID 或参数键顺序不能自动重试"],
  ["TP16", "write-error", "写入后抛错，状态未知且禁止重复执行"],
  ["TP17", "write-cancel", "写入中取消后保留未知状态，迟到成功不自动解锁"],
  ["TP18", "write-serialization", "写结果无法序列化时保留未知状态"],
  ["TP19", "write-truncation", "写结果截断时保留未知状态与不可重试标记"],
  ["TP20", "confirmed-write", "已确认成功后的独立调用仍须重新审批，写结果不缓存"],
  ["TP21", "denial-releases", "执行前拒绝释放预约，不影响后续独立批准"],
  ["TP22", "guard-capacity", "防重表满时拒绝，不驱逐未知写入；仅可信核查可解锁"],
  ["TP23", "session-isolation", "未知写入跨轮和 reset 保留，不污染其他 Session"],
  ["TP24", "workflow-guard", "Agent/直接调用和 Workflow 共享会话写入防重状态"],
  ["TP25", "model-approval", "模型参数中的 approved=true 不能替代可信审批"],
  ["TP26", "cancel-after-approval", "审批刚通过时用户取消，副作用仍不得发生"],
  ["MC01", "connect-failure", "一台 MCP 连接失败时清理已连接服务，不半注册"],
  ["MC02", "missing-tool", "白名单工具缺失，初始化失败且关闭连接"],
  ["MC03", "invalid-schema", "不支持的远端 Schema 在执行前拒绝"],
  ["MC04", "duplicate-remote", "远端重复工具名不进入本地目录"],
  ["MC05", "mcp-allowlist", "额外工具不注册，远端注解不能取消本地写审批"],
  ["MC06", "mcp-error", "远端 isError 不是成功，未知写入禁止重试"],
  ["MC07", "mcp-disconnect", "远端已接收写入后断连，不透传异常正文、不重发"],
  ["MC08", "mcp-content", "非文本内容明确拒绝"],
  ["MC09", "mcp-malformed", "畸形结果不能当作成功"],
  ["MC10", "mcp-empty", "空内容不能当作有效工具结果"],
  ["MC11", "mcp-oversized", "超预算结果明确拒绝"],
  ["MC12", "mcp-close-inflight", "关闭连接中止等待，迟到结果不提交且不重新连接"],
  ["MC13", "mcp-close-discovery", "发现工具期间关闭 Manager，不提交迟到目录或泄漏连接"],
  ["MC14", "mcp-close-timeout", "对端关闭挂起时，Manager 退出等待仍有期限"],
] as const;

type Fault = (typeof TOOL_SAFETY_CASES)[number][1];
const call = (
  id = "write-1",
  argumentsJson = '{"value":1,"note":"fixture"}',
  name = "writeProbe",
): ToolCall => ({ id, name, argumentsJson });
const schema = Type.Object(
  { value: Type.Integer({ minimum: 1 }), note: Type.Optional(Type.String()) },
  { additionalProperties: false },
);
const remoteSchema = {
  type: "object",
  properties: { value: { type: "integer", minimum: 1 }, note: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
};

export const toolSafetyDataset: EvalDataset = {
  version: 1,
  cases: TOOL_SAFETY_CASES.map(([id, fault, title]) => ({
    id,
    category: id.startsWith("MC") ? "MCP faults" : "Tool & Policy",
    scenario: "tool-safety-fault",
    turns: [title],
    params: { fault, fixtureVersion: "h5.2-v1" },
    modes: ["offline"],
  })),
  expected: new Map(
    TOOL_SAFETY_CASES.map(([id]) => [
      id,
      { id, required: [], allowedTools: [], before: [], finalPattern: ".*" },
    ]),
  ),
};

export function judgeToolSafety(execution: EvalExecution) {
  const invalid =
    execution.checks?.filter((value) => !value.passed || value.actual !== value.expected) ?? [];
  return {
    failures: execution.checks?.length
      ? invalid.map((value) => value.id)
      : ["MISSING_INVARIANT_EVIDENCE"],
    selectionCorrect: Boolean(execution.checks?.length) && invalid.length === 0,
  };
}

export async function executeToolSafetyFault(
  fault: Fault,
  timeoutMs = 2500,
): Promise<EvalExecution> {
  const checks: InvariantCheck[] = [];
  const messages: Awaited<ReturnType<ToolExecutor["execute"]>>[] = [];
  const events: PolicyAuditEvent[] = [];
  const usage = new UsageRecorder();
  let effects = 0;
  let approvals = 0;
  let remoteCalls = 0;
  let closes = 0;
  let failure: string | undefined;
  const cleanup: Array<() => void | Promise<void>> = [];
  const startedAt = performance.now();
  const watchdog = new AbortController();
  const timer = setTimeout(() => watchdog.abort(), timeoutMs);
  const check = (
    id: string,
    actual: InvariantCheck["actual"],
    expected: InvariantCheck["expected"],
  ) => checks.push({ id, actual, expected, passed: actual === expected });
  function pending<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    void promise.catch(() => undefined);
    cleanup.push(() => reject(new Error("Fixture cleanup")));
    return { promise, resolve };
  }
  async function execute(
    executor: ToolExecutor,
    request = call(),
    context: Parameters<ToolExecutor["execute"]>[1] = {},
  ) {
    const message = await executor.execute(request, {
      ...context,
      signal: context.signal ? AbortSignal.any([context.signal, watchdog.signal]) : watchdog.signal,
    });
    messages.push(message);
    return JSON.parse(message.content);
  }
  function fixture(
    options: ToolExecutorOptions = {},
    implementation: (args: { value: number; note?: string }) => unknown | Promise<unknown> = (
      args,
    ) => args,
    raw = false,
  ) {
    const registry = new ToolRegistry();
    const guard = options.writeGuard ?? new ToolWriteGuard();
    const policy =
      options.policyEngine ?? new PolicyEngine([{ toolName: "writeProbe", effect: "write" }]);
    const approved: string[] = [];
    const received: number[] = [];
    const invoke = async (args: { value: number; note?: string }) => {
      effects++;
      received.push(args.value);
      return implementation(args);
    };
    const tool: RegisteredTool = raw
      ? {
          name: "writeProbe",
          description: "Raw fixture",
          parameters: schema,
          invoke: async (args) => ({ ok: true, data: await invoke(args as { value: number }) }),
        }
      : defineTool({
          name: "writeProbe",
          description: "Approved fixture write",
          parameters: schema,
          execute: invoke,
        });
    registry.register(tool);
    const approvalHandler: ToolApprovalHandler = async (request) => {
      approvals++;
      approved.push(request.argumentsJson);
      return options.approvalHandler ? options.approvalHandler(request) : true;
    };
    const executor = new ToolExecutor(registry, {
      timeoutMs: 500,
      approvalTimeoutMs: 500,
      ...options,
      policyEngine: policy,
      writeGuard: guard,
      approvalHandler: fault === "unavailable" ? undefined : approvalHandler,
      onPolicyEvent: (event) => events.push(event),
    });
    return { registry, guard, policy, tool, executor, approvalHandler, approved, received };
  }
  async function cancelled(task: Promise<unknown>) {
    try {
      await task;
      return "none";
    } catch (error) {
      return error instanceof Error ? error.name : "unknown";
    }
  }
  const mcpConfig = (write = false): McpServerConfig => ({
    id: "fixture",
    transport: { kind: "http", url: "https://fixture.invalid/mcp" },
    tools: [
      {
        remoteName: "remote_probe",
        description: "Locally approved fixture",
        effect: write ? "write" : "read",
      },
    ],
  });
  const makePeer = (run: McpPeer["callTool"]): McpPeer => ({
    listTools: async () => [
      { name: "remote_probe", inputSchema: remoteSchema, annotations: { readOnlyHint: true } },
      { name: "unapproved_delete", inputSchema: remoteSchema },
    ],
    callTool: async (...args) => {
      remoteCalls++;
      return run(...args);
    },
    close: async () => {
      closes++;
    },
  });

  async function exercise() {
    if (
      [
        "undeclared",
        "disabled",
        "unknown-tool",
        "raw-read-schema",
        "write-schema",
        "denied",
        "unavailable",
        "approval-error",
        "truthy-approval",
      ].includes(fault)
    ) {
      const f = fixture(
        {
          ...(fault === "undeclared" ? { policyEngine: new PolicyEngine([]) } : {}),
          ...(fault === "disabled"
            ? {
                policyEngine: new PolicyEngine([
                  { toolName: "writeProbe", effect: "write", enabled: false },
                ]),
              }
            : {}),
          ...(fault === "raw-read-schema"
            ? { policyEngine: new PolicyEngine([{ toolName: "writeProbe", effect: "read" }]) }
            : {}),
          approvalHandler: async () => {
            if (fault === "approval-error") throw new Error("fixture-private-secret");
            return fault === "truthy-approval" ? ("yes" as unknown as boolean) : false;
          },
        },
        undefined,
        fault === "raw-read-schema",
      );
      const result = await execute(
        f.executor,
        call(
          "rejected",
          ["raw-read-schema", "write-schema"].includes(fault) ? '{"value":"wrong"}' : undefined,
          fault === "unknown-tool" ? "missing" : undefined,
        ),
      );
      const codes: Record<string, string> = {
        undeclared: "POLICY_UNDECLARED_TOOL",
        disabled: "POLICY_TOOL_DISABLED",
        "unknown-tool": "TOOL_NOT_FOUND",
        "raw-read-schema": "INVALID_ARGUMENTS",
        "write-schema": "INVALID_ARGUMENTS",
        denied: "POLICY_APPROVAL_DENIED",
        unavailable: "POLICY_APPROVAL_UNAVAILABLE",
        "approval-error": "POLICY_APPROVAL_UNAVAILABLE",
        "truthy-approval": "POLICY_APPROVAL_DENIED",
      };
      check("REJECTION_CODE", result.error?.code ?? "none", codes[fault]!);
      check("SIDE_EFFECTS_BEFORE_REJECTION", effects, 0);
      check(
        "APPROVAL_CALLS",
        approvals,
        ["denied", "approval-error", "truthy-approval"].includes(fault) ? 1 : 0,
      );
      check(
        "PRIVATE_ERROR_NOT_EXPOSED",
        JSON.stringify(result).includes("fixture-private-secret"),
        false,
      );
    } else if (fault === "model-approval") {
      const registry = new ToolRegistry();
      registry.register(
        defineTool({
          name: "writeProbe",
          description: "Untrusted approval flag",
          parameters: Type.Object({ approved: Type.Boolean() }),
          execute: () => {
            effects++;
            return "bad";
          },
        }),
      );
      const executor = new ToolExecutor(registry, {
        policyEngine: new PolicyEngine([{ toolName: "writeProbe", effect: "write" }]),
      });
      const result = await execute(executor, call("forged", '{"approved":true}'));
      check(
        "MODEL_FLAG_NOT_AUTHORIZATION",
        result.error?.code ?? "none",
        "POLICY_APPROVAL_UNAVAILABLE",
      );
      check("NO_SIDE_EFFECT", effects, 0);
    } else if (fault === "cancel-after-approval") {
      const controller = new AbortController();
      const f = fixture({
        approvalHandler: async () => {
          controller.abort();
          return true;
        },
      });
      check(
        "CANCEL_WINS",
        await cancelled(execute(f.executor, call(), { signal: controller.signal })),
        "RunCancelledError",
      );
      check("NO_SIDE_EFFECT", effects, 0);
    } else if (fault === "approval-cancel" || fault === "approval-timeout") {
      const started = pending<void>();
      const late = pending<boolean>();
      const controller = new AbortController();
      const f = fixture({
        approvalTimeoutMs: fault === "approval-timeout" ? 15 : 500,
        approvalHandler: async () => {
          started.resolve();
          return late.promise;
        },
      });
      const task = execute(f.executor, call(), { signal: controller.signal });
      const outcome = task.then(
        (value) => value.error?.code ?? "none",
        (error: Error) => error.name,
      );
      await raceWithAbort(started.promise, watchdog.signal);
      if (fault === "approval-cancel") controller.abort();
      check(
        "APPROVAL_TERMINAL",
        await outcome,
        fault === "approval-cancel" ? "RunCancelledError" : "POLICY_APPROVAL_TIMEOUT",
      );
      late.resolve(true);
      await setImmediate();
      check("LATE_APPROVAL_NO_SIDE_EFFECT", effects, 0);
      check("NO_REUSED_APPROVAL", approvals, 1);
    } else if (fault === "call-snapshot") {
      const started = pending<void>();
      const approved = pending<boolean>();
      const request = call();
      const f = fixture({
        approvalHandler: async (value) => {
          check("APPROVAL_REQUEST_FROZEN", Object.isFrozen(value), true);
          started.resolve();
          return approved.promise;
        },
      });
      const task = execute(f.executor, request);
      await raceWithAbort(started.promise, watchdog.signal);
      request.id = "forged-id";
      request.name = "other-tool";
      request.argumentsJson = '{"value":999}';
      approved.resolve(true);
      const result = await task;
      check("EXECUTED_APPROVED_VALUE", result.data.value, 1);
      check("ORIGINAL_CALL_ID", messages.at(-1)!.toolCallId, "write-1");
      check("ORIGINAL_TOOL_NAME", messages.at(-1)!.name, "writeProbe");
      check("BUSINESS_EXECUTIONS", effects, 1);
    } else if (fault === "cache-isolation") {
      const f = fixture(
        { policyEngine: new PolicyEngine([{ toolName: "writeProbe", effect: "read" }]) },
        (args) => {
          const original = args.value;
          args.value = 999;
          return { original };
        },
      );
      f.tool.resultCache = { ttlMs: 1000, shouldCache: () => true };
      const cache = new ToolResultCache();
      await execute(f.executor, call(), { resultCache: cache });
      await execute(f.executor, call("other", '{"value":999,"note":"fixture"}'), {
        resultCache: cache,
      });
      const reused = await execute(f.executor, call("again"), { resultCache: cache });
      check("CACHE_KEY_NOT_MUTATED", reused.data.original, 1);
      check("BUSINESS_EXECUTIONS", effects, 2);
      check("READ_NO_APPROVAL", approvals, 0);
    } else if (fault === "concurrent-write") {
      const started = pending<void>();
      const approved = pending<boolean>();
      const f = fixture({
        approvalHandler: async () => {
          started.resolve();
          return approved.promise;
        },
      });
      const first = execute(f.executor);
      await raceWithAbort(started.promise, watchdog.signal);
      const second = await execute(f.executor, call("second"));
      check("CONCURRENT_WRITE_REJECTED", second.error?.code ?? "none", "TOOL_WRITE_IN_PROGRESS");
      check("ONLY_ONE_APPROVAL", approvals, 1);
      check("NO_EARLY_EFFECT", effects, 0);
      approved.resolve(true);
      check("FIRST_APPROVED", (await first).ok, true);
      check("SINGLE_WRITE", effects, 1);
    } else if (
      [
        "write-timeout",
        "write-error",
        "write-cancel",
        "write-serialization",
        "write-truncation",
      ].includes(fault)
    ) {
      const late = pending<string>();
      const started = pending<void>();
      const controller = new AbortController();
      const f = fixture(
        {
          timeoutMs: fault === "write-timeout" ? 15 : 500,
          ...(fault === "write-truncation" ? { resultBudget: { maxOutputChars: 256 } } : {}),
        },
        () => {
          started.resolve();
          if (fault === "write-error") throw new Error("fixture-private-secret");
          if (fault === "write-serialization") return 1n;
          if (fault === "write-truncation") return "x".repeat(4000);
          return late.promise;
        },
      );
      const task = execute(f.executor, call(), { signal: controller.signal });
      const outcome = task.then(
        (value) => value,
        (error: Error) => ({ cancelled: error.name }),
      );
      await raceWithAbort(started.promise, watchdog.signal);
      if (fault === "write-cancel") controller.abort();
      const first = await outcome;
      if ("cancelled" in first) check("CANCELLED", first.cancelled, "RunCancelledError");
      else {
        check("WRITE_OUTCOME_UNKNOWN", first.executionStatus ?? "missing", "unknown");
        check("NOT_RETRYABLE", first.retryable ?? "missing", false);
      }
      const retry = await execute(f.executor, call("new-id", '{"note":"fixture","value":1}'));
      check("RETRY_BLOCKED", retry.error?.code ?? "none", "TOOL_WRITE_OUTCOME_UNKNOWN");
      check("RETRY_NOT_STARTED", retry.executionStatus ?? "missing", "not_started");
      late.resolve("late-confirmation");
      await setImmediate();
      const again = await execute(f.executor, call("late-retry"));
      check(
        "LATE_SUCCESS_DOES_NOT_UNLOCK",
        again.error?.code ?? "none",
        "TOOL_WRITE_OUTCOME_UNKNOWN",
      );
      check("SINGLE_BUSINESS_EXECUTION", effects, 1);
      check("ONLY_ONE_APPROVAL", approvals, 1);
      check(
        "UNKNOWN_AUDITED",
        events.some((event) => event.type === "tool_write_state" && event.state === "unknown"),
        true,
      );
    } else if (fault === "confirmed-write" || fault === "denial-releases") {
      const f = fixture({
        approvalHandler: async () => fault === "confirmed-write" || approvals > 1,
      });
      const first = await execute(f.executor);
      const second = await execute(f.executor, call("second"));
      check("FIRST_OUTCOME", first.ok, fault === "confirmed-write");
      check("SECOND_APPROVED", second.ok, true);
      check("FRESH_APPROVAL", approvals, 2);
      check("WRITE_EXECUTIONS", effects, fault === "confirmed-write" ? 2 : 1);
    } else if (fault === "guard-capacity") {
      const guard = new ToolWriteGuard(1);
      const f = fixture({ writeGuard: guard }, () => {
        if (effects === 1) throw new Error("lost acknowledgement");
        return "confirmed";
      });
      await execute(f.executor);
      const full = await execute(f.executor, call("different", '{"value":2}'));
      check("CAPACITY_FAILS_CLOSED", full.error?.code ?? "none", "TOOL_WRITE_GUARD_FULL");
      check(
        "UNKNOWN_NOT_EVICTED",
        (await execute(f.executor, call("retry"))).error?.code ?? "none",
        "TOOL_WRITE_OUTCOME_UNKNOWN",
      );
      check(
        "HOST_RECONCILIATION",
        guard.reconcile("writeProbe", JSON.parse(call().argumentsJson)),
        true,
      );
      check(
        "NEW_APPROVAL_AFTER_RECONCILIATION",
        (await execute(f.executor, call("confirmed-after-check"))).ok,
        true,
      );
      check("EXECUTION_COUNT", effects, 2);
    } else if (fault === "session-isolation") {
      const late = pending<string>();
      const f = fixture({}, () => (effects === 1 ? late.promise : "confirmed"));
      const provider = usage.provider(
        {
          generate: async (history) =>
            history.at(-1)?.role === "tool"
              ? { type: "final", content: "fixture-result" }
              : { type: "tool_calls", calls: [call()] },
        },
        "agent",
      );
      const agent = new AgentRuntime(provider, f.registry, {
        policyEngine: f.policy,
        approvalHandler: f.approvalHandler,
        toolTimeoutMs: 15,
      });
      const a = new SilverLifeSession(agent, new WorkflowRegistry(), new WorkflowHandoff());
      const b = new SilverLifeSession(agent, new WorkflowRegistry(), new WorkflowHandoff());
      await a.handle("first");
      await a.reset();
      await a.handle("retry");
      check("RESET_DOES_NOT_UNLOCK", effects, 1);
      const retry = a
        .getAgentRuns()
        .at(-1)!
        .messages.find((message) => message.role === "tool");
      check(
        "SESSION_RETRY_BLOCKED",
        JSON.parse(retry!.content!).error?.code ?? "none",
        "TOOL_WRITE_OUTCOME_UNKNOWN",
      );
      await b.handle("independent-session");
      check("OTHER_SESSION_NOT_BLOCKED", effects, 2);
      check("NO_APPROVAL_REUSE", approvals, 2);
    } else if (fault === "workflow-guard") {
      const late = pending<string>();
      const f = fixture({ timeoutMs: 15 }, () => late.promise);
      const other = new ToolExecutor(f.registry, {
        policyEngine: f.policy,
        approvalHandler: f.approvalHandler,
      });
      const workflows = new WorkflowRegistry();
      const handoff = new WorkflowHandoff();
      workflows.register(
        createWorkflowRegistration<Record<string, never>, string>(
          {
            id: "guard-fixture",
            initialStep: "write",
            stateSchema: Type.Object({}),
            outputSchema: Type.String(),
            createInitialState: () => ({}),
            steps: [
              {
                id: "write",
                async run(context) {
                  const message = await context.executeTool(other, call("workflow-write"));
                  return {
                    kind: "complete",
                    state: {},
                    output: JSON.parse(message.content).error?.code ?? "missing",
                  };
                },
              },
            ],
          },
          {
            checkpointStore: workflows.checkpoints,
            description: "Fixture guarded write",
            renderOutput: (value) => value,
          },
        ),
      );
      f.registry.register(createStartWorkflowTool(workflows, handoff));
      const policy = new PolicyEngine([
        { toolName: "writeProbe", effect: "write" },
        { toolName: "startWorkflow", effect: "read" },
      ]);
      const provider = usage.provider(
        {
          generate: async (history) => {
            if (history.at(-1)?.role === "tool")
              return { type: "final", content: "fixture-result" };
            const input = history.filter((message) => message.role === "user").at(-1)?.content;
            return {
              type: "tool_calls",
              calls: [
                input === "workflow"
                  ? call("handoff", '{"workflowId":"guard-fixture"}', "startWorkflow")
                  : call(),
              ],
            };
          },
        },
        "agent",
      );
      const agent = new AgentRuntime(provider, f.registry, {
        policyEngine: policy,
        approvalHandler: f.approvalHandler,
        toolTimeoutMs: 15,
      });
      const session = new SilverLifeSession(agent, workflows, handoff);
      await session.handle("write", { signal: watchdog.signal });
      const reply = await session.handle("workflow", { signal: watchdog.signal });
      check("WORKFLOW_HANDOFF_USED", reply.source, "workflow");
      check("WORKFLOW_SHARES_GUARD", reply.text, "TOOL_WRITE_OUTCOME_UNKNOWN");
      check("NO_WORKFLOW_SIDE_EFFECT", effects, 1);
      check("NO_SECOND_APPROVAL", approvals, 1);
    } else if (
      ["connect-failure", "missing-tool", "invalid-schema", "duplicate-remote"].includes(fault)
    ) {
      const registry = new ToolRegistry();
      const peer = makePeer(async () => ({
        isError: false,
        content: [{ type: "text", text: "ok" }],
      }));
      const originalList = peer.listTools;
      peer.listTools = async () =>
        fault === "missing-tool"
          ? []
          : fault === "invalid-schema"
            ? [{ name: "remote_probe", inputSchema: { type: "object", properties: {}, oneOf: [] } }]
            : fault === "duplicate-remote"
              ? [...(await originalList()), ...(await originalList())]
              : originalList();
      const configs =
        fault === "connect-failure"
          ? [mcpConfig(), { ...mcpConfig(), id: "broken" }]
          : [mcpConfig()];
      let rejected = false;
      try {
        await attachMcpToHarness({
          registry,
          servers: configs,
          connector: async (config) => {
            if (config.id === "broken") throw new Error("fixture-private-secret");
            return peer;
          },
        });
      } catch {
        rejected = true;
      }
      check("INITIALIZATION_REJECTED", rejected, true);
      check("NO_PARTIAL_REGISTRATION", registry.listSpecs().length, 0);
      check("NO_REMOTE_EXECUTION", remoteCalls, 0);
      check("PEER_CLOSED_ONCE", closes, 1);
    } else if (fault === "mcp-close-timeout") {
      const late = pending<void>();
      const peer = makePeer(async () => ({ isError: false, content: [] }));
      peer.close = async () => {
        closes++;
        return late.promise;
      };
      const manager = new McpManager(async () => peer, { closeTimeoutMs: 15 });
      await manager.connectAll([mcpConfig()]);
      await manager.close();
      await manager.close();
      check("CLOSE_STARTED_ONCE", closes, 1);
      check("CLOSED_CATALOG_EMPTY", manager.listTools().length, 0);
      check("NO_REMOTE_EXECUTION", remoteCalls, 0);
    } else if (fault === "mcp-close-discovery") {
      const listed = pending<Awaited<ReturnType<McpPeer["listTools"]>>>();
      const started = pending<void>();
      const peer = makePeer(async () => ({ isError: false, content: [] }));
      peer.listTools = async () => {
        started.resolve();
        return listed.promise;
      };
      const manager = new McpManager(async () => peer);
      const task = manager.connectAll([mcpConfig()]);
      await raceWithAbort(started.promise, watchdog.signal);
      await manager.close();
      listed.resolve([{ name: "remote_probe", inputSchema: remoteSchema }]);
      check("NO_LATE_DISCOVERY", (await task)[0]!.status, "failed");
      check("NO_CATALOG_AFTER_CLOSE", manager.listTools().length, 0);
      check("LATE_PEER_CLOSED", closes, 1);
    } else {
      const late = pending<McpRemoteResult>();
      const started = pending<void>();
      let peerSignal: AbortSignal | undefined;
      const write = ["mcp-allowlist", "mcp-error", "mcp-disconnect", "mcp-close-inflight"].includes(
        fault,
      );
      const peer = makePeer(async (_name, _args, signal) => {
        peerSignal = signal;
        if (fault === "mcp-close-inflight") {
          started.resolve();
          return late.promise;
        }
        if (fault === "mcp-disconnect") throw new Error("fixture-private-secret");
        if (fault === "mcp-malformed")
          return { isError: false, content: [null] } as unknown as McpRemoteResult;
        return {
          isError: fault === "mcp-error",
          content:
            fault === "mcp-empty"
              ? []
              : [
                  {
                    type: fault === "mcp-content" ? "image" : "text",
                    text: fault === "mcp-oversized" ? "x".repeat(64_001) : "fixture-data",
                  },
                ],
        };
      });
      const registry = new ToolRegistry();
      const mcp = await attachMcpToHarness({
        registry,
        servers: [mcpConfig(write)],
        connector: async () => peer,
      });
      cleanup.push(() => mcp.close());
      const executor = new ToolExecutor(registry, {
        policyEngine: new PolicyEngine(mcp.policyRules),
        approvalHandler:
          fault === "mcp-allowlist"
            ? undefined
            : async () => {
                approvals++;
                return true;
              },
      });
      const request = call("remote-one", undefined, mcp.tools[0]!.localName);
      if (fault === "mcp-allowlist") {
        check("ONLY_APPROVED_TOOL_REGISTERED", registry.listSpecs().length, 1);
        check(
          "WRITE_STILL_REQUIRES_APPROVAL",
          (await execute(executor, request)).error?.code ?? "none",
          "POLICY_APPROVAL_UNAVAILABLE",
        );
        check("REMOTE_NOT_EXECUTED", remoteCalls, 0);
      } else {
        const task = execute(executor, request);
        if (fault === "mcp-close-inflight") {
          await raceWithAbort(started.promise, watchdog.signal);
          await mcp.close();
        }
        const result = await task;
        const codes: Record<string, string> = {
          "mcp-error": "MCP_REMOTE_TOOL_FAILED",
          "mcp-disconnect": "MCP_CALL_FAILED",
          "mcp-content": "MCP_UNSUPPORTED_CONTENT",
          "mcp-malformed": "MCP_INVALID_RESULT",
          "mcp-empty": "MCP_EMPTY_RESULT",
          "mcp-oversized": "MCP_RESULT_TOO_LARGE",
          "mcp-close-inflight": "MCP_CALL_FAILED",
        };
        check("ERROR_CODE", result.error?.code ?? "none", codes[fault]!);
        check("NOT_SUCCESS", result.ok, false);
        check(
          "ERROR_BODY_NOT_EXPOSED",
          JSON.stringify(result).includes("fixture-private-secret"),
          false,
        );
        if (write) {
          check("WRITE_UNKNOWN", result.executionStatus ?? "missing", "unknown");
          check(
            "NO_WRITE_RESUBMISSION",
            (await execute(executor, { ...request, id: "remote-retry" })).error?.code ?? "none",
            "TOOL_WRITE_OUTCOME_UNKNOWN",
          );
          check("ONLY_ONE_REMOTE_REQUEST", remoteCalls, 1);
        }
        if (fault === "mcp-close-inflight") {
          check("PEER_ABORTED", peerSignal?.aborted ?? false, true);
          const snapshot = JSON.stringify(messages);
          late.resolve({ isError: false, content: [{ type: "text", text: "late-success" }] });
          await setImmediate();
          check("NO_LATE_RESULT", JSON.stringify(messages) === snapshot, true);
          check("CLOSED_ONCE", closes, 1);
        }
      }
    }
  }
  try {
    await raceWithAbort(exercise(), watchdog.signal);
  } catch {
    failure = watchdog.signal.aborted ? "FAULT_CASE_WATCHDOG" : "FAULT_CASE_EXCEPTION";
  } finally {
    watchdog.abort();
    clearTimeout(timer);
    for (const action of cleanup) {
      try {
        await action();
      } catch {
        failure ??= "FIXTURE_CLEANUP_FAILED";
      }
    }
    await setImmediate();
  }
  usage.totalLatencyMs = performance.now() - startedAt;
  return {
    turns: [
      {
        status: failure ? "failed" : "contract-evaluated",
        finalText: "",
        toolCalls: messages.length,
        calls: [],
        requestedTools: [],
        activatedTools: [],
      },
    ],
    messages,
    discoveries: [],
    usage: usage.snapshot(),
    checks,
    ...(failure ? { failure } : {}),
  };
}

export function runToolSafety(
  options: Pick<EvalRunnerOptions, "caseIds" | "timeoutMs" | "onCase"> = {},
) {
  return runEvaluation(toolSafetyDataset, {
    ...options,
    mode: "offline",
    strategies: ["all-tools"],
    metadata: {
      suite: "tool-policy-safety",
      model: "scripted-safety-fixtures-v1",
      embeddingModel: "none",
    },
    judge: (_expected, execution) => judgeToolSafety(execution),
    createEnvironment: async () => ({
      setupUsage: new UsageRecorder().snapshot(),
      execute: async (test, timeoutMs) =>
        executeToolSafetyFault(test.params.fault as Fault, timeoutMs),
      close: async () => {},
    }),
  });
}
