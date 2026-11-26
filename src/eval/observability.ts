import Type from "typebox";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { AgentRuntime } from "../agent/runtime.ts";
import { raceWithAbort } from "../agent/abort.ts";
import { ToolRegistry, defineTool } from "../tools/registry.ts";
import { ToolExecutor } from "../tools/executor.ts";
import { PolicyEngine } from "../policy/engine.ts";
import { SilverLifeSession } from "../app/session.ts";
import { WorkflowRegistry } from "../workflow/registry.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import { createStartWorkflowTool } from "../workflow/tool.ts";
import { createWorkflowRegistration } from "../workflow/adapter.ts";
import { createFileTraceLogger, type FileTraceLogger } from "../observability/trace.ts";
import { createSessionTraceBridge } from "../observability/session-trace.ts";
import type { AgentTraceEvent } from "../agent/trace.ts";
import type { ModelResponse } from "../agent/types.ts";
import { UsageRecorder } from "./usage.ts";
import { runEvaluation, type EvalRunnerOptions } from "./runner.ts";
import type { EvalDataset, EvalExecution, InvariantCheck } from "./types.ts";

export const OBSERVABILITY_CASES = [
  ["OB01", "correlation", "真实 Session-Agent-Workflow-工具-审批-Checkpoint 的日志关联完整"],
  ["OB02", "privacy", "参数、正文、未知字段、已知密钥及异常标识符不进入 Trace"],
  ["OB03", "observer-error", "观察回调抛错不重试或改变业务结果"],
  ["OB04", "sink-error", "写入失败只报告一次，业务继续，关闭仍完成"],
  ["OB05", "backpressure", "写入挂起时队列字节有界，超额丢弃可观测，恢复后排空"],
  ["OB06", "invalid-event", "非法元数据拒绝，不调用事件 getter/toJSON；随后继续记录"],
  ["OB07", "ordered-close", "事件快照按序落盘，重复 close 共用完成结果，关闭后不追加"],
  ["OB08", "append", "追加文件保留历史，不同 Logger 使用独立身份和序号"],
  ["OB09", "init-error", "文件初始化失败只输出固定安全错误"],
  ["OB10", "identity", "事件不能覆盖 Host 任务身份，其他 Session 的事件拒绝"],
  ["OB11", "budget-stop", "预算终止记录真实原因，未执行工具不会被记录成成功"],
  ["OB12", "cancel-late", "取消及迟到模型结果保留取消状态，不出现迟到工具执行"],
] as const;
type Fault = (typeof OBSERVABILITY_CASES)[number][1];
interface Row {
  type: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  parentRunId?: string;
  modelCall?: number;
  sequence: number;
  loggerId: string;
  timestamp: string;
  status?: string;
  event?: { type: string; outcome?: string };
}
const secret = "fixture-private-secret";
export const observabilityDataset: EvalDataset = {
  version: 1,
  cases: OBSERVABILITY_CASES.map(([id, fault, title]) => ({
    id,
    category: "Observability",
    scenario: "observability-fault",
    turns: [title],
    params: { fault, fixtureVersion: "h5.5-v1" },
    modes: ["offline"],
  })),
  expected: new Map(
    OBSERVABILITY_CASES.map(([id]) => [
      id,
      { id, required: [], allowedTools: [], before: [], finalPattern: ".*" },
    ]),
  ),
};
export function judgeObservability(execution: EvalExecution) {
  const invalid =
    execution.checks?.filter((value) => !value.passed || value.actual !== value.expected) ?? [];
  return {
    failures: execution.checks?.length
      ? invalid.map((value) => value.id)
      : ["MISSING_INVARIANT_EVIDENCE"],
    selectionCorrect: Boolean(execution.checks?.length) && invalid.length === 0,
  };
}
async function removeFixture(directory: string) {
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith("silverlife-observability-")
  )
    throw new Error("Unexpected observability temporary path");
  await rm(resolved, { recursive: true, force: true });
}

export async function executeObservability(fault: Fault, timeoutMs = 3000): Promise<EvalExecution> {
  const checks: InvariantCheck[] = [];
  const check = (
    id: string,
    actual: InvariantCheck["actual"],
    expected: InvariantCheck["expected"],
  ) => checks.push({ id, actual, expected, passed: actual === expected });
  const usage = new UsageRecorder();
  const watchdog = new AbortController();
  const timer = setTimeout(() => watchdog.abort(), timeoutMs);
  const start = performance.now();
  const root = await mkdtemp(path.join(os.tmpdir(), "silverlife-observability-"));
  const filePath = path.join(root, "trace.jsonl");
  const loggers: FileTraceLogger[] = [];
  const logger = async (options: Parameters<typeof createFileTraceLogger>[1] = {}) => {
    const value = await createFileTraceLogger(filePath, options);
    loggers.push(value);
    return value;
  };
  const rows = async (): Promise<Row[]> =>
    (await readFile(filePath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  function barrier<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const release = barrier<void>();
  let failure: string | undefined;
  async function exercise() {
    if (fault === "backpressure") {
      let alerts = 0;
      let closes = 0;
      const trace = await logger({
        maxEventBytes: 256,
        maxPendingBytes: 512,
        onError: () => {
          alerts++;
        },
        openFile: async () => ({
          appendFile: async () => release.promise,
          close: async () => {
            closes++;
          },
        }),
      });
      trace.write({
        type: "tools_exposed",
        source: "search",
        toolNames: Array(32).fill("tool-name-".repeat(10)),
      });
      check("SINGLE_EVENT_SIZE_BOUND", trace.snapshot().droppedEvents, 1);
      check("OVERSIZE_NOT_QUEUED", trace.snapshot().pendingBytes, 0);
      for (let index = 0; index < 32; index++)
        trace.write({ type: "model_requested", modelCall: index });
      check("QUEUE_BOUND", trace.snapshot().pendingBytes <= 512, true);
      check("DROPS_VISIBLE", trace.snapshot().droppedEvents > 0, true);
      check("ONE_OVERLOAD_ALERT", alerts, 1);
      release.resolve();
      await trace.close();
      check("QUEUE_DRAINED", trace.snapshot().pendingBytes, 0);
      check("VALID_EVENTS_WRITTEN", trace.snapshot().writtenEvents > 0, true);
      check("CLOSE_ONCE", closes, 1);
    } else if (fault === "privacy" || fault === "invalid-event") {
      let getters = 0;
      let alerts = 0;
      const trace = await logger({
        secrets: [secret],
        onError: () => {
          alerts++;
        },
      });
      if (fault === "privacy") {
        trace.write({
          type: "tool_finished",
          toolCallId: `call-${secret}`,
          toolName: "probe",
          ok: true,
          outputChars: 12,
          content: secret,
          argumentsJson: secret,
          apiKey: secret,
          messages: [{ content: secret }],
          toolNames: [secret],
        });
      } else {
        trace.write(
          Object.defineProperty({}, "type", {
            get: () => {
              getters++;
              return "run_started";
            },
          }),
        );
        trace.write({ type: "model_requested", modelCall: 1n });
        const value = {
          type: "run_started",
          maxModelCalls: 2,
          toJSON: () => {
            getters++;
            return { content: secret };
          },
        };
        trace.write(
          Object.defineProperty(value, "content", {
            get: () => {
              getters++;
              return secret;
            },
          }),
        );
      }
      await trace.close();
      const text = await readFile(filePath, "utf8");
      const records = await rows();
      check("NO_SECRET", text.includes(secret), false);
      check("NO_BODY_FIELDS", /"(?:content|argumentsJson|apiKey|messages)"\s*:/.test(text), false);
      check("ONE_SAFE_RECORD", records.length, 1);
      if (fault === "invalid-event") {
        check("NO_ACCESSORS_INVOKED", getters, 0);
        check("ONE_INVALID_ALERT", alerts, 1);
        check("DROPPED_INVALID", trace.snapshot().droppedEvents, 2);
      }
    } else if (fault === "ordered-close" || fault === "append") {
      const trace = await logger();
      const event = { type: "model_requested", modelCall: 1 };
      trace.write(event);
      event.modelCall = 99;
      const closing = trace.close();
      check("IDEMPOTENT_CLOSE", trace.close() === closing, true);
      await closing;
      trace.write({ type: "run_started" });
      if (fault === "append") {
        const next = await logger();
        next.write({ type: "run_started" });
        await next.close();
      }
      const records = await rows();
      check("RECORD_COUNT", records.length, fault === "append" ? 2 : 1);
      check("IMMUTABLE_SNAPSHOT", records[0].modelCall ?? -1, 1);
      check(
        "TIMESTAMPS_VALID",
        records.every((r) => Number.isFinite(Date.parse(r.timestamp))),
        true,
      );
      if (fault === "append")
        check("LOGGER_IDENTITIES_DISTINCT", records[0].loggerId !== records[1].loggerId, true);
      check(
        "SEQUENCE_STARTS_AT_ONE",
        records.every((r) => r.sequence === 1),
        true,
      );
    } else if (fault === "init-error") {
      const blocker = path.join(root, secret);
      await writeFile(blocker, "file", "utf8");
      let message = "none";
      try {
        await createFileTraceLogger(path.join(blocker, "trace.jsonl"));
      } catch (error) {
        message = error instanceof Error ? error.message : "unknown";
      }
      check("SAFE_INIT_ERROR", message, "Trace 日志初始化失败，请检查日志路径和写入权限");
      check("NO_PATH_SECRET", message.includes(secret), false);
    } else if (fault === "identity") {
      const written: object[] = [];
      let rejected = 0;
      const bridge = createSessionTraceBridge(
        "owner",
        (event) => written.push(event),
        () => {
          rejected++;
        },
      );
      bridge.agent({ type: "run_started", maxModelCalls: 1, maxToolCalls: 1 });
      bridge.session({
        type: "session_agent_started",
        sessionId: "owner",
        taskId: "task",
        runId: "run",
      });
      bridge.agent({
        type: "model_requested",
        modelCall: 1,
        messageCount: 2,
        sessionId: "forged",
        taskId: "forged",
        runId: "forged",
      } as AgentTraceEvent);
      bridge.session({
        type: "session_agent_started",
        sessionId: "foreign",
        taskId: "foreign",
        runId: "foreign",
      });
      check("UNBOUND_AND_FOREIGN_REJECTED", rejected, 2);
      check(
        "ONLY_OWNER_EVENTS",
        written.every((e) => (e as Row).sessionId === "owner"),
        true,
      );
      check("HOST_RUN_WINS", (written[1] as Row).runId ?? "missing", "run");
      check("HOST_TASK_WINS", (written[1] as Row).taskId ?? "missing", "task");
    } else {
      let alerts = 0;
      let closes = 0;
      let reads = 0;
      let writes = 0;
      let approvals = 0;
      const trace = await logger(
        fault === "sink-error"
          ? {
              onError: () => {
                alerts++;
                throw new Error("observer");
              },
              openFile: async () => ({
                appendFile: async () => {
                  throw new Error(secret);
                },
                close: async () => {
                  closes++;
                },
              }),
            }
          : {},
      );
      const bridge = createSessionTraceBridge("observed-session", (event) => {
        if (fault === "observer-error") throw new Error(secret);
        trace.write(event);
      });
      const registry = new ToolRegistry();
      registry.register(
        defineTool({
          name: "readProbe",
          description: "read",
          parameters: Type.Object({}),
          execute: () => {
            reads++;
            return { text: secret };
          },
        }),
      );
      registry.register(
        defineTool({
          name: "writeProbe",
          description: "write",
          parameters: Type.Object({}),
          execute: () => {
            writes++;
            return {};
          },
        }),
      );
      const policy = new PolicyEngine([
        { toolName: "readProbe", effect: "read" },
        { toolName: "writeProbe", effect: "write" },
        { toolName: "startWorkflow", effect: "read" },
      ]);
      const approvalHandler = async () => {
        approvals++;
        return false;
      };
      const executor = new ToolExecutor(registry, { policyEngine: policy, approvalHandler });
      const workflows = new WorkflowRegistry();
      const handoff = new WorkflowHandoff();
      workflows.register(
        createWorkflowRegistration(
          {
            id: "observed-workflow",
            initialStep: "step",
            stateSchema: Type.Object({ done: Type.Boolean() }),
            outputSchema: Type.String(),
            createInitialState: () => ({ done: false }),
            steps: [
              {
                id: "step",
                run: async ({ state, services }) => {
                  await services.llm.generate({
                    schema: Type.Object({ n: Type.Integer() }),
                    messages: [
                      { role: "system", content: "fixture" },
                      { role: "user", content: secret },
                    ],
                  });
                  await services.tools.execute({
                    id: "workflow-write",
                    name: "writeProbe",
                    argumentsJson: "{}",
                  });
                  return {
                    kind: "complete",
                    state: { ...state, done: true },
                    output: "workflow-finished",
                  };
                },
              },
            ],
          },
          {
            checkpointStore: workflows.checkpoints,
            description: "fixture",
            renderOutput: (value) => value,
            services: {
              executor,
              provider: usage.provider(
                { generate: async () => ({ type: "final", content: '{"n":1}' }) },
                "agent",
              ),
            },
          },
        ),
      );
      registry.register(createStartWorkflowTool(workflows, handoff));
      const entered = barrier<void>();
      const late = barrier<ModelResponse>();
      const responses: ModelResponse[] = [
        { type: "tool_calls", calls: [{ id: "read-1", name: "readProbe", argumentsJson: "{}" }] },
        ...(fault === "correlation"
          ? [
              {
                type: "tool_calls" as const,
                calls: [
                  {
                    id: "start-1",
                    name: "startWorkflow",
                    argumentsJson: '{"workflowId":"observed-workflow"}',
                  },
                ],
              },
            ]
          : []),
        { type: "final", content: secret },
      ];
      const agent = new AgentRuntime(
        usage.provider(
          {
            generate: async () => {
              entered.resolve();
              if (fault === "cancel-late") return late.promise;
              const value = responses.shift();
              if (!value) throw new Error("Unexpected fixture call");
              return value;
            },
          },
          "agent",
        ),
        registry,
        {
          policyEngine: policy,
          approvalHandler,
          maxModelCalls: fault === "budget-stop" ? 1 : 5,
          onEvent: bridge.agent,
        },
      );
      const session = new SilverLifeSession(agent, workflows, handoff, {
        id: "observed-session",
        onEvent: bridge.session,
      });
      const controller = new AbortController();
      const task = session.handle(secret, {
        signal: AbortSignal.any([controller.signal, watchdog.signal]),
      });
      if (fault === "cancel-late") {
        await entered.promise;
        controller.abort();
      }
      const reply = await task;
      if (fault === "cancel-late") {
        late.resolve({
          type: "tool_calls",
          calls: [{ id: "late", name: "readProbe", argumentsJson: "{}" }],
        });
        await setImmediate();
      }
      await trace.close();
      check(
        "SESSION_STATUS",
        reply.status,
        fault === "budget-stop"
          ? "max_model_calls"
          : fault === "cancel-late"
            ? "cancelled"
            : "completed",
      );
      check("EXPECTED_READS", reads, fault === "budget-stop" || fault === "cancel-late" ? 0 : 1);
      check("NO_WRITE_EFFECT", writes, 0);
      if (fault === "sink-error") {
        check("ONE_IO_ALERT", alerts, 1);
        check("FAILED_VISIBLE", trace.snapshot().failed, true);
        check("CLOSED_ONCE", closes, 1);
      } else if (fault === "observer-error") {
        check("OBSERVER_DOES_NOT_RETRY", reads, 1);
        check("NO_PARTIAL_TRACE", trace.snapshot().writtenEvents, 0);
      } else {
        const records = await rows();
        check("NO_RAW_PRIVATE_TEXT", (await readFile(filePath, "utf8")).includes(secret), false);
        check("NO_TRACE_LOSS", trace.snapshot().droppedEvents, 0);
        check(
          "ORDERED_SEQUENCE",
          records.every((r, index) => r.sequence === index + 1),
          true,
        );
        if (fault === "correlation") {
          const parent = records.find((r) => r.type === "session_agent_started")!;
          check("PARENT_EXISTS", Boolean(parent), true);
          check(
            "AGENT_EVENTS_HAVE_HOST_RUN",
            records
              .filter((r) => ["model_requested", "tool_finished", "run_finished"].includes(r.type))
              .every(
                (r) =>
                  r.sessionId === parent.sessionId &&
                  r.taskId === parent.taskId &&
                  r.runId === parent.runId,
              ),
            true,
          );
          const child = records.filter(
            (r) => r.type.startsWith("workflow_") && r.type !== "workflow_handoff",
          );
          check(
            "CHILD_CONTEXT_COMPLETE",
            child.length > 0 &&
              child.every(
                (r) =>
                  r.sessionId === parent.sessionId &&
                  r.taskId === parent.taskId &&
                  r.parentRunId === parent.runId &&
                  r.runId === reply.runId &&
                  r.runId !== parent.runId,
              ),
            true,
          );
          check(
            "APPROVAL_TRACED",
            child.some(
              (r) =>
                r.type === "workflow_policy" &&
                r.event?.type === "tool_approval_resolved" &&
                r.event.outcome === "denied",
            ),
            true,
          );
          check(
            "CHECKPOINT_TRACED",
            child.some((r) => r.type === "workflow_checkpoint_saved" && r.status === "completed"),
            true,
          );
          check(
            "NODE_TRACED",
            child.some((r) => r.type === "workflow_llm_finished"),
            true,
          );
          check("ONE_APPROVAL", approvals, 1);
        } else
          check(
            "STOP_REASON_TRACED",
            records.some((r) => r.type === "run_finished" && r.status === reply.status),
            true,
          );
      }
    }
  }
  try {
    await raceWithAbort(exercise(), watchdog.signal);
  } catch {
    failure = watchdog.signal.aborted ? "OBSERVABILITY_WATCHDOG" : "OBSERVABILITY_EXCEPTION";
  } finally {
    watchdog.abort();
    clearTimeout(timer);
    release.resolve();
    for (const trace of loggers) await trace.close();
    await removeFixture(root);
  }
  usage.totalLatencyMs = performance.now() - start;
  return {
    turns: [
      {
        status: failure ? "failed" : "contract-evaluated",
        finalText: "",
        toolCalls: 0,
        calls: [],
        activatedTools: [],
        requestedTools: [],
      },
    ],
    usage: usage.snapshot(),
    discoveries: [],
    messages: [],
    checks,
    ...(failure ? { failure } : {}),
  };
}
export function runObservability(
  options: Pick<EvalRunnerOptions, "caseIds" | "timeoutMs" | "onCase"> = {},
) {
  return runEvaluation(observabilityDataset, {
    ...options,
    mode: "offline",
    strategies: ["all-tools"],
    metadata: {
      suite: "observability",
      model: "scripted-observability-fixtures-v1",
      embeddingModel: "none",
    },
    judge: (_expected, execution) => judgeObservability(execution),
    createEnvironment: async () => ({
      setupUsage: new UsageRecorder().snapshot(),
      execute: async (test, timeoutMs) =>
        executeObservability(test.params.fault as Fault, timeoutMs),
      close: async () => {},
    }),
  });
}
