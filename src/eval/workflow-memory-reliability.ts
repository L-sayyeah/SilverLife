import Type from "typebox";
import { setImmediate } from "node:timers/promises";
import { AgentRuntime } from "../agent/runtime.ts";
import type { AgentMessage } from "../agent/types.ts";
import { raceWithAbort } from "../agent/abort.ts";
import { SilverLifeSession } from "../app/session.ts";
import { InMemoryWorkflowCheckpointStore, type WorkflowCheckpoint } from "../memory/checkpoint.ts";
import { InMemorySessionMemoryStore, type AgentContextCache } from "../memory/session-store.ts";
import { jsonClone } from "../memory/json.ts";
import { WorkflowRunner } from "../workflow/runner.ts";
import type { WorkflowDefinition, WorkflowStepResult } from "../workflow/types.ts";
import { WorkflowRegistry } from "../workflow/registry.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import { createWorkflowRegistration } from "../workflow/adapter.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { UsageRecorder } from "./usage.ts";
import { runEvaluation, type EvalRunnerOptions } from "./runner.ts";
import type { EvalDataset, EvalExecution, InvariantCheck } from "./types.ts";

export const WORKFLOW_MEMORY_CASES = [
  ["WF01", "create-before", "创建记录失败，业务零执行"],
  ["WF02", "create-ack", "创建已提交但应答丢失，读回确认后继续"],
  ["WF03", "claim-before", "步骤领取失败，业务零执行"],
  ["WF04", "claim-ack", "领取已提交但应答丢失，不重复领取或执行业务"],
  ["WF05", "result-before", "步骤已执行但结果未提交，拒绝自动重放"],
  ["WF06", "result-ack", "结果提交后应答丢失，不重复业务步骤"],
  ["WF07", "ready-recovery", "步骤边界已提交而确认读失败，重建 Runner 只执行下一步"],
  ["WF08", "concurrent-resume", "两个 Runner 并发恢复等待，只有一个执行"],
  ["WF09", "concurrent-recovery", "两个 Runner 并发恢复 ready，只有一个执行"],
  ["WF10", "unsafe-recovery", "执行中及旧版无标记记录均拒绝自动恢复"],
  ["WF11", "terminal-replay", "终态和旧 revision 不能再次恢复"],
  ["WF12", "foreign-session", "其他会话无法恢复或取消本会话记录"],
  ["WF13", "forged-state", "调用方伪造状态不替代已提交状态"],
  ["WF14", "cancel-race", "取消与恢复争抢同一 revision，只有一个成功"],
  ["WF15", "invalid-result", "未知步骤结果失败退出，不能循环重复执行业务"],
  ["WF16", "usage-rollback", "CAS 不允许累计用量回退或修改终态"],
  ["WF17", "json-boundary", "拒绝 getter、隐藏字段和畸形数组，不执行 getter"],
  ["WF18", "snapshot-copy", "返回快照和状态副本不能污染存储记录"],
  ["WF19", "initial-recovery", "初始 ready 恢复保留原始输入，不采纳恢复请求的新输入"],
  ["WF20", "load-failure", "恢复读取失败时不执行业务"],
  ["WF21", "terminal-ack", "终态已提交但应答与确认读均失败，恢复仅返回结果"],
  ["MM01", "same-session", "同 Store 同会话多个实例串行执行并读取最新历史"],
  ["MM02", "session-isolation", "不同会话历史及执行锁隔离"],
  ["MM03", "cache-before", "上下文保存失败仅补交内存，不再次调用 Agent"],
  ["MM04", "cache-ack", "上下文已提交但应答丢失，读回确认成功"],
  ["MM05", "diagnostic-failure", "诊断日志故障不将完成的任务变为失败或重试"],
  ["MM06", "projection-failure", "Workflow 结果投影保存失败，仅恢复投影，不重放已提交步骤"],
  ["MM07", "session-unsafe", "执行结果未知的 Workflow 阻止新 Agent 及 reset"],
  ["MM08", "reset-failure", "清理存储失败不提前清空可恢复历史"],
  ["MM09", "late-cancel", "取消后的迟到步骤结果不改变已提交状态"],
  ["MM10", "terminal-projection", "会话恢复未确认的终态提交，不重新请求 Agent 或启动 Workflow"],
] as const;

type Fault = (typeof WORKFLOW_MEMORY_CASES)[number][1];
type State = { count: number };
type Snapshot = Awaited<ReturnType<WorkflowRunner<State, string>["run"]>>;

export const workflowMemoryDataset: EvalDataset = {
  version: 1,
  cases: WORKFLOW_MEMORY_CASES.map(([id, fault, title]) => ({
    id,
    category: id.startsWith("WF") ? "Workflow checkpoint" : "Session memory",
    scenario: "workflow-memory-fault",
    turns: [title],
    params: { fault, fixtureVersion: "h5.3-v1" },
    modes: ["offline"],
  })),
  expected: new Map(
    WORKFLOW_MEMORY_CASES.map(([id]) => [
      id,
      {
        id,
        required: [],
        allowedTools: [],
        before: [],
        finalPattern: ".*",
      },
    ]),
  ),
};

/** 注入存储提交前/提交后错误，不替换 Runner 的恢复或 CAS 逻辑。 */
class FaultStore extends InMemoryWorkflowCheckpointStore {
  createFault?: "before" | "after";
  casFaultAt = 0;
  casFault?: "before" | "after";
  casCalls = 0;
  loadFailures = 0;
  failConfirmationRead = false;
  last?: WorkflowCheckpoint;
  override async create(snapshot: WorkflowCheckpoint) {
    this.last = jsonClone(snapshot);
    if (this.createFault === "before") throw new Error("Injected create failure");
    await super.create(snapshot);
    if (this.createFault === "after") {
      if (this.failConfirmationRead) this.loadFailures++;
      throw new Error("Injected create acknowledgement loss");
    }
  }
  override async load(runId: string) {
    if (this.loadFailures > 0) {
      this.loadFailures--;
      throw new Error("Injected read failure");
    }
    return super.load(runId);
  }
  override async compareAndSwap(runId: string, revision: number, next: WorkflowCheckpoint) {
    const injected = ++this.casCalls === this.casFaultAt;
    if (injected && this.casFault === "before") throw new Error("Injected CAS failure");
    const committed = await super.compareAndSwap(runId, revision, next);
    if (committed) this.last = jsonClone(next);
    if (injected && this.casFault === "after") {
      if (this.failConfirmationRead) this.loadFailures++;
      throw new Error("Injected CAS acknowledgement loss");
    }
    return committed;
  }
}

class FaultMemory extends InMemorySessionMemoryStore {
  saveFault?: "before" | "after";
  failDiagnostics = false;
  failClear = false;
  override saveAgentContext(id: string, cache: AgentContextCache) {
    if (this.saveFault === "before") throw new Error("Injected memory save failure");
    super.saveAgentContext(id, cache);
    if (this.saveFault === "after") throw new Error("Injected memory acknowledgement loss");
  }
  override append(...args: Parameters<InMemorySessionMemoryStore["append"]>) {
    if (this.failDiagnostics) throw new Error("Injected conversation log failure");
    return super.append(...args);
  }
  override appendAgentRun(...args: Parameters<InMemorySessionMemoryStore["appendAgentRun"]>) {
    if (this.failDiagnostics) throw new Error("Injected agent log failure");
    super.appendAgentRun(...args);
  }
  override clear(id: string) {
    if (this.failClear) throw new Error("Injected clear failure");
    super.clear(id);
  }
}

export function judgeWorkflowMemory(execution: EvalExecution) {
  const invalid = execution.checks?.filter((c) => !c.passed || c.actual !== c.expected) ?? [];
  return {
    failures: execution.checks?.length ? invalid.map((c) => c.id) : ["MISSING_INVARIANT_EVIDENCE"],
    selectionCorrect: Boolean(execution.checks?.length) && invalid.length === 0,
  };
}

export async function executeWorkflowMemoryFault(
  fault: Fault,
  timeoutMs = 3000,
): Promise<EvalExecution> {
  const checks: InvariantCheck[] = [];
  const watchdog = new AbortController();
  const timer = setTimeout(() => watchdog.abort(), timeoutMs);
  const startedAt = performance.now();
  const usage = new UsageRecorder();
  const check = (
    id: string,
    actual: InvariantCheck["actual"],
    expected: InvariantCheck["expected"],
  ) => checks.push({ id, actual, expected, passed: actual === expected });
  const settled = async (task: Promise<unknown>) => {
    try {
      await task;
      return "fulfilled";
    } catch {
      return "rejected";
    }
  };
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const entered = barrier();
  const release = barrier();
  const store = new FaultStore();
  let first = 0;
  let second = 0;
  const inputs: Array<string | undefined> = [];
  const definition: WorkflowDefinition<State, string> = {
    id: "reliability-probe",
    initialStep: "first",
    stateSchema: Type.Object({ count: Type.Integer() }, { additionalProperties: false }),
    outputSchema: Type.String(),
    createInitialState: () => ({ count: 0 }),
    steps: [
      {
        id: "first",
        run: ({ state, input }) => {
          first++;
          inputs.push(input);
          if (fault === "invalid-result")
            return { kind: "invalid", state } as unknown as WorkflowStepResult<State, string>;
          const next = { count: state.count + 1 };
          return ["result-before", "result-ack", "ready-recovery", "concurrent-recovery"].includes(
            fault,
          )
            ? { kind: "next", state: next, nextStep: "second" }
            : { kind: "wait", state: next, resumeAt: "second", prompt: "continue?" };
        },
      },
      {
        id: "second",
        run: async ({ state, input }) => {
          second++;
          inputs.push(input);
          entered.resolve();
          if (fault === "late-cancel") await release.promise;
          return {
            kind: "complete",
            state: { count: state.count + 1 },
            output: `done:${state.count + 1}`,
          };
        },
      },
    ],
  };
  const runner = () => new WorkflowRunner(definition, { checkpointStore: store });
  const opts = { sessionId: "session-a", signal: watchdog.signal };
  const start = () => runner().run("original input", opts);
  const recover = (s: WorkflowCheckpoint) => runner().recoverById(s.runId, s.revision, opts);
  const resume = (s: WorkflowCheckpoint) =>
    runner().resumeById(s.runId, s.revision, "answer", opts);
  async function exercise() {
    if (["create-before", "create-ack", "initial-recovery"].includes(fault)) {
      store.createFault = fault === "create-before" ? "before" : "after";
      store.failConfirmationRead = fault === "initial-recovery";
      const outcome = await settled(start());
      check("START_OUTCOME", outcome, fault === "create-ack" ? "fulfilled" : "rejected");
      check("FIRST_STEP_COUNT", first, fault === "create-ack" ? 1 : 0);
      if (fault === "initial-recovery") {
        const result = await recover(store.last!);
        check("ORIGINAL_INPUT", inputs[0] ?? "missing", "original input");
        check("RECOVERY_STATUS", result.status, "waiting_for_input");
        check("FIRST_EXECUTED_ONCE", first, 1);
      }
    } else if (
      [
        "claim-before",
        "claim-ack",
        "result-before",
        "result-ack",
        "ready-recovery",
        "concurrent-recovery",
      ].includes(fault)
    ) {
      store.casFaultAt = fault.startsWith("claim") ? 1 : 2;
      store.casFault = fault.endsWith("before") ? "before" : "after";
      store.failConfirmationRead = ["ready-recovery", "concurrent-recovery"].includes(fault);
      const outcome = await settled(start());
      const confirmed = ["claim-ack", "result-ack"].includes(fault);
      check("START_OUTCOME", outcome, confirmed ? "fulfilled" : "rejected");
      check("FIRST_EXECUTED", first, fault === "claim-before" ? 0 : 1);
      if (fault === "claim-before") {
        check("UNCLAIMED_READY", store.last!.executionState!, "ready");
        await recover(store.last!);
        check("RECOVERED_ONCE", first, 1);
      } else if (fault === "result-before") {
        check("UNKNOWN_EXECUTION", store.last!.executionState!, "executing");
        check("UNSAFE_RECOVERY_REJECTED", await settled(recover(store.last!)), "rejected");
        check("NO_REPLAY", first, 1);
      } else if (store.failConfirmationRead) {
        const saved = store.last!;
        check("COMMITTED_BOUNDARY", saved.executionState!, "ready");
        const results = await Promise.allSettled(
          fault === "concurrent-recovery" ? [recover(saved), recover(saved)] : [recover(saved)],
        );
        check("ONE_RECOVERY_WINNER", results.filter((r) => r.status === "fulfilled").length, 1);
        check("FIRST_NOT_REPLAYED", first, 1);
        check("SECOND_EXECUTED_ONCE", second, 1);
        check("NO_NEW_INPUT_FOR_NEXT_STEP", inputs[1] === undefined, true);
      } else check("NEXT_STEP_COUNT", second, fault === "result-ack" ? 1 : 0);
    } else if (fault === "concurrent-resume" || fault === "cancel-race") {
      const saved = await start();
      const results = await Promise.allSettled([
        resume(saved),
        fault === "cancel-race"
          ? runner().cancel(saved.runId, saved.revision, opts)
          : resume(saved),
      ]);
      check("ONE_CAS_WINNER", results.filter((r) => r.status === "fulfilled").length, 1);
      const latest = (await store.load(saved.runId))!;
      check("QUERY_NOT_REPEATED", first, 1);
      check("RESUME_EFFECT_COUNT", second, latest.status === "completed" ? 1 : 0);
    } else if (fault === "unsafe-recovery") {
      const saved = await start();
      for (const marker of ["executing", undefined] as const) {
        const copy: WorkflowCheckpoint = {
          ...saved,
          runId: `unsafe-${marker ?? "legacy"}`,
          status: "running",
        };
        delete (copy as { prompt?: string }).prompt;
        if (marker) (copy as { executionState?: string }).executionState = marker;
        await store.create(copy);
        check(`REJECT_${marker ?? "legacy"}`, await settled(recover(copy)), "rejected");
      }
      check("NO_RESUME_EFFECT", second, 0);
    } else if (fault === "terminal-replay" || fault === "terminal-ack") {
      const saved = await start();
      const done = await resume(saved);
      if (fault === "terminal-ack") {
        // 另起一次等待任务，在最终结果提交处同时丢失应答和确认读。
        const waiting = await start();
        store.casFaultAt = store.casCalls + 2;
        store.casFault = "after";
        store.failConfirmationRead = true;
        check("FINAL_ACK_UNCONFIRMED", await settled(resume(waiting)), "rejected");
        const committed = store.last!;
        check("TERMINAL_STORED", committed.status, "completed");
        const before = second;
        const restored = await recover(committed);
        check("RESULT_RESTORED", restored.output!, "done:2");
        check("NO_FINAL_STEP_REPLAY", second, before);
        return;
      }
      check("TERMINAL_REJECTED", await settled(resume(done)), "rejected");
      check("STALE_REJECTED", await settled(resume(saved)), "rejected");
      check("RECOVERY_RETURNS_COMMITTED_RESULT", (await recover(done)).output!, "done:2");
      check("ONE_FINISH", second, 1);
    } else if (fault === "foreign-session") {
      const saved = await start();
      check(
        "FOREIGN_RESUME",
        await settled(
          runner().resumeById(saved.runId, saved.revision, "evil", { sessionId: "session-b" }),
        ),
        "rejected",
      );
      check(
        "FOREIGN_CANCEL",
        await settled(runner().cancel(saved.runId, saved.revision, { sessionId: "session-b" })),
        "rejected",
      );
      check("FOREIGN_LIST_EMPTY", (await store.listWaiting("session-b")).length, 0);
      check("NO_FOREIGN_EFFECT", second, 0);
    } else if (fault === "forged-state") {
      const saved = await start();
      const result = await runner().resume({ ...saved, state: { count: 900 } }, "answer", opts);
      check("STORED_STATE_USED", result.state.count, 2);
      check("FINISH_COUNT", second, 1);
    } else if (fault === "invalid-result") {
      const result = await start();
      check("INVALID_RESULT_FAILED", result.error?.code ?? "none", "WORKFLOW_RESULT_INVALID");
      check("NO_LOOP_REPLAY", first, 1);
    } else if (fault === "usage-rollback") {
      const saved = await start();
      const { prompt: _prompt, ...base } = saved;
      void _prompt;
      check(
        "USAGE_ROLLBACK_REJECTED",
        await store.compareAndSwap(saved.runId, saved.revision, {
          ...base,
          revision: saved.revision + 1,
          status: "running",
          usage: { ...saved.usage, steps: 0 },
        }),
        false,
      );
      const done = await resume(saved);
      check(
        "TERMINAL_IMMUTABLE",
        await store.compareAndSwap(done.runId, done.revision, {
          ...done,
          revision: done.revision + 1,
        }),
        false,
      );
    } else if (fault === "json-boundary") {
      let getters = 0;
      const accessor = Object.defineProperty({}, "value", {
        enumerable: true,
        get: () => {
          getters++;
          return 1;
        },
      });
      const hidden = Object.defineProperty({}, "value", { value: 1 });
      const extras = Object.assign([1], { extra: 2 });
      for (const [index, value] of [accessor, hidden, extras, new Array(2)].entries()) {
        let rejected = false;
        try {
          jsonClone(value);
        } catch {
          rejected = true;
        }
        check(`INVALID_JSON_${index}`, rejected, true);
      }
      check("GETTER_NOT_EXECUTED", getters, 0);
    } else if (fault === "snapshot-copy") {
      const saved = await start();
      saved.state.count = 999;
      const loaded = (await store.load(saved.runId))! as Snapshot;
      loaded.state.count = 888;
      const result = await resume(saved);
      check("STATE_ISOLATED", result.state.count, 2);
      check("ONLY_ONE_FINISH", second, 1);
    } else if (fault === "load-failure") {
      const saved = await start();
      store.loadFailures = 1;
      check("LOAD_FAILURE_REJECTED", await settled(resume(saved)), "rejected");
      check("NO_EFFECT_ON_LOAD_FAILURE", second, 0);
    } else if (fault === "late-cancel") {
      const saved = await start();
      const controller = new AbortController();
      const task = runner().resumeById(saved.runId, saved.revision, "answer", {
        ...opts,
        signal: controller.signal,
      });
      await entered.promise;
      controller.abort();
      const cancelled = await task;
      const before = JSON.stringify(await store.load(saved.runId));
      release.resolve();
      await setImmediate();
      check("CANCELLED_STATUS", cancelled.status, "cancelled");
      check(
        "LATE_RESULT_NOT_SAVED",
        JSON.stringify(await store.load(saved.runId)) === before,
        true,
      );
      check("ONE_STEP_EXECUTION", second, 1);
    } else {
      const memory = new FaultMemory();
      const workflows = new WorkflowRegistry(store);
      const observed: AgentMessage[][] = [];
      let modelCalls = 0;
      const handoff = new WorkflowHandoff();
      const provider = usage.provider(
        {
          generate: async (messages) => {
            modelCalls++;
            observed.push(structuredClone(messages));
            if (fault === "same-session" || fault === "session-isolation") {
              entered.resolve();
              await release.promise;
            }
            if (fault === "projection-failure" || fault === "terminal-projection")
              handoff.request(definition.id);
            return { type: "final", content: `answer-${modelCalls}` };
          },
        },
        "agent",
      );
      const agent = new AgentRuntime(provider, new ToolRegistry());
      const session = (id = "shared") =>
        new SilverLifeSession(agent, workflows, handoff, { id, memoryStore: memory });
      if (fault === "same-session" || fault === "session-isolation") {
        const a = session();
        const b = session(fault === "same-session" ? "shared" : "other");
        const task = a.handle("first request", { signal: watchdog.signal });
        await entered.promise;
        if (fault === "same-session") {
          check("CONCURRENT_SESSION_BLOCKED", await settled(b.handle("overlap")), "rejected");
          check("NO_SECOND_MODEL", modelCalls, 1);
          release.resolve();
          await task;
          await b.handle("follow-up");
          check(
            "LATEST_HISTORY_LOADED",
            observed[1].some((m) => m.content === "first request"),
            true,
          );
        } else {
          const other = b.handle("private-other");
          await setImmediate();
          check("OTHER_SESSION_NOT_LOCKED", modelCalls, 2);
          release.resolve();
          await Promise.all([task, other]);
          check(
            "HISTORY_ISOLATED",
            observed[1].some((m) => m.content === "first request"),
            false,
          );
          check(
            "EVENTS_ISOLATED",
            memory.list("shared").some((e) => e.input === "private-other"),
            false,
          );
        }
      } else if (fault === "cache-before" || fault === "cache-ack") {
        const a = session();
        memory.saveFault = fault === "cache-before" ? "before" : "after";
        const result = await a.handle("business request");
        check(
          "MEMORY_COMMIT_STATUS",
          result.status,
          fault === "cache-ack" ? "completed" : "failed",
        );
        check("BUSINESS_CALLED_ONCE", modelCalls, 1);
        if (fault === "cache-before") {
          check("NO_PARTIAL_CACHE", memory.loadAgentContext("shared") === undefined, true);
          // 持续故障时也不能启动新 Agent；重建同会话实例后只补交缓存。
          await session().handle("retry while storage is down");
          check("STORAGE_RETRY_NO_AGENT", modelCalls, 1);
          memory.saveFault = undefined;
          const repaired = await session().handle("recover");
          check("MEMORY_ONLY_RECOVERY", repaired.status, "completed");
          check("NO_BUSINESS_REPLAY", modelCalls, 1);
          check(
            "CACHE_RESTORED",
            memory.loadAgentContext("shared")!.messages.some((m) => m.content === "answer-1"),
            true,
          );
        }
      } else if (fault === "diagnostic-failure") {
        memory.failDiagnostics = true;
        const reply = await session().handle("request");
        check("BUSINESS_STILL_COMPLETED", reply.status, "completed");
        check("CACHE_COMMITTED", Boolean(memory.loadAgentContext("shared")), true);
        check("NO_DIAGNOSTIC_RETRY", modelCalls, 1);
      } else if (fault === "projection-failure" || fault === "terminal-projection") {
        const completing: WorkflowDefinition<State, string> = {
          ...definition,
          initialStep: "second",
        };
        workflows.register(
          createWorkflowRegistration(completing, {
            checkpointStore: store,
            description: "probe",
            renderOutput: (v) => v,
          }),
        );
        if (fault === "projection-failure") {
          let saves = 0;
          const original = memory.saveAgentContext.bind(memory);
          memory.saveAgentContext = (id, cache) => {
            if (++saves === 2) throw new Error("Injected projection failure");
            original(id, cache);
          };
        } else {
          store.casFaultAt = 2;
          store.casFault = "after";
          store.failConfirmationRead = true;
        }
        const a = session();
        const result = await a.handle("start workflow");
        check("PROJECTION_FAILURE_REPORTED", result.status, "failed");
        check("BUSINESS_CHECKPOINT_COMPLETED", store.last!.status, "completed");
        check("BUSINESS_ONCE", second, 1);
        const repaired = await session().handle("recover");
        check("ORIGINAL_RESULT_RESTORED", repaired.text, "done:1");
        check("NO_WORKFLOW_REPLAY", second, 1);
        check("NO_NEW_AGENT", modelCalls, 1);
      } else if (fault === "session-unsafe") {
        const initial = await start();
        const { prompt: _prompt, ...base } = initial;
        void _prompt;
        const unknown: WorkflowCheckpoint = {
          ...base,
          runId: "unsafe-session",
          sessionId: "shared",
          status: "running",
          executionState: "executing",
          startContext: { ...base.startContext, sessionId: "shared" },
        };
        await store.create(unknown);
        workflows.register(
          createWorkflowRegistration(definition, {
            checkpointStore: store,
            description: "probe",
            renderOutput: (v) => v,
          }),
        );
        const a = session();
        const reply = await a.handle("do it again");
        check("UNKNOWN_STEP_BLOCKED", reply.status, "failed");
        check("NO_AGENT_RESTART", modelCalls, 0);
        check("RESET_CANNOT_ERASE_UNKNOWN", await settled(a.reset()), "rejected");
        check("UNKNOWN_RETAINED", (await store.load(unknown.runId))!.status, "running");
      } else if (fault === "reset-failure") {
        const a = session();
        await a.handle("remember this");
        memory.failClear = true;
        check("RESET_FAILED", await settled(a.reset()), "rejected");
        await a.handle("follow-up");
        check(
          "PREVIOUS_HISTORY_RETAINED",
          observed[1].some((m) => m.content === "remember this"),
          true,
        );
      }
    }
  }
  let failure: string | undefined;
  try {
    await raceWithAbort(exercise(), watchdog.signal);
  } catch {
    failure = watchdog.signal.aborted ? "FAULT_CASE_WATCHDOG" : "FAULT_CASE_EXCEPTION";
  } finally {
    watchdog.abort();
    clearTimeout(timer);
    release.resolve();
    await setImmediate();
  }
  usage.totalLatencyMs = performance.now() - startedAt;
  return {
    turns: [
      {
        status: failure ? "failed" : "contract-evaluated",
        finalText: "",
        toolCalls: 0,
        calls: [],
        requestedTools: [],
        activatedTools: [],
      },
    ],
    messages: [],
    discoveries: [],
    usage: usage.snapshot(),
    checks,
    ...(failure ? { failure } : {}),
  };
}

export function runWorkflowMemory(
  options: Pick<EvalRunnerOptions, "caseIds" | "timeoutMs" | "onCase"> = {},
) {
  return runEvaluation(workflowMemoryDataset, {
    ...options,
    mode: "offline",
    strategies: ["all-tools"],
    metadata: {
      suite: "workflow-memory-reliability",
      model: "scripted-workflow-fixtures-v1",
      embeddingModel: "none",
    },
    judge: (_expected, execution) => judgeWorkflowMemory(execution),
    createEnvironment: async () => ({
      setupUsage: new UsageRecorder().snapshot(),
      execute: async (test, timeoutMs) =>
        executeWorkflowMemoryFault(test.params.fault as Fault, timeoutMs),
      close: async () => {},
    }),
  });
}
