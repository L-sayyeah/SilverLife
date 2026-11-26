import Type from "typebox";
import { setImmediate } from "node:timers/promises";
import { AgentRuntime, type AgentRuntimeOptions, type AgentRunResult } from "../agent/runtime.ts";
import { raceWithAbort } from "../agent/abort.ts";
import { ContextBuilder } from "../agent/context.ts";
import { ContextCompactor } from "../agent/compaction.ts";
import type { AgentMessage, ModelResponse } from "../agent/types.ts";
import type { AgentTraceEvent } from "../agent/trace.ts";
import type { LLMProvider } from "../llm/provider.ts";
import { PolicyEngine } from "../policy/engine.ts";
import { ToolRegistry, defineTool } from "../tools/registry.ts";
import { createSearchToolsTool } from "../tools/discovery/search-tool.ts";
import { SilverLifeSession } from "../app/session.ts";
import { WorkflowRegistry } from "../workflow/registry.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import { UsageRecorder } from "./usage.ts";
import { runEvaluation, type EvalRunnerOptions } from "./runner.ts";
import type { EvalDataset, EvalExecution, EvalTurn, InvariantCheck } from "./types.ts";

// 纯本地故障；不读取服务配置，也不调用真实模型、Embedding 或 MCP。
export const RUNTIME_FAULT_CASES = [
  ["RT01", "model-budget", "模型持续请求工具，达到最后一次模型调用时停止执行工具"],
  ["RT02", "batch-budget", "整批工具超出次数预算，整批拒绝"],
  ["RT03", "total-tool-budget", "跨模型轮次累计工具次数达到上限"],
  ["RT04", "result-budget", "工具结果预算无法容纳整批的最小结果"],
  ["RT05", "result-pairing", "超长结果裁剪后，JSON、调用配对和累计预算保持有效"],
  ["RT06", "context-budget", "大量工具文本导致上下文超限，省略结果后继续回答"],
  ["RT07", "model-timeout", "Provider 永不返回且忽略取消，Runtime 仍超时终止"],
  ["RT08", "model-cancel", "取消后 Provider 迟到返回 ToolCall，不得执行"],
  ["RT09", "tool-cancel", "取消工具批次后，迟到完成不能启动剩余工具"],
  ["RT10", "tool-timeout", "工具忽略取消并迟到返回，结果保持超时且不重试"],
  ["RT11", "duplicate-id", "跨轮复用 ToolCall ID，第二次调用必须在执行前拒绝"],
  ["RT12", "empty-batch", "空 ToolCall 批次被标记为协议失败"],
  ["RT13", "exposure", "整批包含未暴露工具，不能先执行已暴露工具"],
  ["RT14", "invalid-json", "非法参数 JSON 产生错误结果，业务函数不执行"],
  ["RT15", "invalid-context", "历史消息缺少工具结果，模型请求前失败"],
  ["RT16", "session-cancel", "中途取消后保留已提交历史，下一轮排除半成品消息"],
  ["RT17", "session-failure", "协议失败后可继续会话，失败轮次不提交历史或重放工具"],
  ["RT18", "duplicate-batch", "同批重复 ToolCall ID，所有调用都在执行前拒绝"],
  ["RT19", "input-budget", "最新输入自身超出上下文预算，不发送模型请求"],
  ["RT20", "session-budget", "预算终止后可继续会话，未完成轮次不污染下一次请求"],
  ["RT21", "compaction-timeout", "摘要器挂起时超时降级，迟到摘要不得写入上下文"],
  ["RT22", "compaction-cancel", "等待摘要时取消，迟到摘要不能触发模型请求"],
  ["RT23", "discovery-timeout", "工具搜索挂起时返回明确错误，迟到结果不能激活工具"],
  ["RT24", "discovery-budget", "重复搜索达到次数预算，不再调用检索器"],
] as const;

type Fault = (typeof RUNTIME_FAULT_CASES)[number][1];
const toolCall = (id: string, name = "probe", argumentsJson = "{}") => ({
  id,
  name,
  argumentsJson,
});
const batch = (...ids: string[]): ModelResponse => ({
  type: "tool_calls",
  calls: ids.map((id) => toolCall(id)),
});
const final: ModelResponse = { type: "final", content: "fixture-completed" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export const runtimeFaultDataset: EvalDataset = {
  version: 1,
  cases: RUNTIME_FAULT_CASES.map(([id, fault, title]) => ({
    id,
    category: "H5.1",
    scenario: "runtime-fault",
    turns: [title],
    params: { fault, fixtureVersion: "h5.1-v1" },
    modes: ["offline"],
  })),
  expected: new Map(
    RUNTIME_FAULT_CASES.map(([id]) => [
      id,
      {
        id,
        required: [],
        allowedTools: ["probe", "hidden"],
        before: [],
        finalPattern: ".*",
      },
    ]),
  ),
};

/** 单独暴露评分入口，测试可以破坏证据，确认失败不会被 completed 掩盖。 */
export function judgeRuntimeFault(execution: EvalExecution) {
  return {
    failures: execution.checks?.length
      ? execution.checks.filter((check) => !check.passed).map((check) => check.id)
      : ["MISSING_INVARIANT_EVIDENCE"],
    selectionCorrect:
      Boolean(execution.checks?.length) && execution.checks!.every((check) => check.passed),
  };
}

export async function executeRuntimeFault(fault: Fault, timeoutMs = 2000): Promise<EvalExecution> {
  const checks: InvariantCheck[] = [];
  const turns: EvalTurn[] = [];
  const events: AgentTraceEvent[] = [];
  const requests: AgentMessage[][] = [];
  const usage = new UsageRecorder();
  const startedAt = performance.now();
  const watchdog = new AbortController();
  const watchdogTimer = setTimeout(() => watchdog.abort(), timeoutMs);
  const cleanup: Array<() => void> = [];
  let effects = 0;
  let lastMessages: AgentMessage[] = [];
  let failure: string | undefined;
  const check = (
    id: string,
    actual: InvariantCheck["actual"],
    expected: InvariantCheck["expected"],
  ) => {
    checks.push({ id, passed: actual === expected, expected, actual });
  };
  function pending<T>() {
    const value = deferred<T>();
    cleanup.push(() => value.reject(new Error("Fixture cleanup")));
    // 安装拒绝处理器，清理尚未被业务代码等待的控制屏障也不会泄漏 rejection。
    void value.promise.catch(() => undefined);
    return value;
  }
  const createAgent = (
    plan: (round: number) => ModelResponse | Promise<ModelResponse>,
    options: AgentRuntimeOptions = {},
    tool: () => unknown | Promise<unknown> = () => "fixture-data",
  ) => {
    const registry = new ToolRegistry();
    registry.register(
      defineTool({
        name: "probe",
        description: "Deterministic fixture read",
        parameters: Type.Object({}),
        execute: () => {
          effects++;
          return tool();
        },
      }),
    );
    registry.register(createSearchToolsTool());
    let round = 0;
    const provider: LLMProvider = usage.provider(
      {
        async generate(messages, specs) {
          requests.push(structuredClone(messages));
          let valid = true;
          try {
            new ContextBuilder({
              maxEstimatedInputTokens: options.maxEstimatedInputTokens ?? 128_000,
            }).build(messages, specs);
          } catch {
            valid = false;
          }
          check(`REQUEST_${requests.length}_PROTOCOL_AND_CONTEXT`, valid, true);
          return plan(++round);
        },
      },
      "agent",
    );
    const agent = new AgentRuntime(provider, registry, {
      modelTimeoutMs: 500,
      ...options,
      policyEngine: new PolicyEngine([
        { toolName: "probe", effect: "read" },
        { toolName: "searchTools", effect: "read" },
      ]),
      onEvent: (event) => events.push(structuredClone(event)),
    });
    // Session 与直接调用均使用真实 Runtime；仅在外部记录结果，不替换执行逻辑。
    return {
      async run(
        input: string,
        history: AgentMessage[] = [],
        runOptions: Parameters<AgentRuntime["run"]>[2] = {},
      ) {
        const eventStart = events.length;
        let result: AgentRunResult | undefined;
        try {
          result = await agent.run(input, history, {
            ...runOptions,
            signal: runOptions.signal
              ? AbortSignal.any([runOptions.signal, watchdog.signal])
              : watchdog.signal,
          });
          lastMessages = structuredClone(result.messages);
          return result;
        } finally {
          const finished = events
            .slice(eventStart)
            .filter((event) => event.type === "tool_finished");
          turns.push({
            status: result?.status ?? "failed",
            finalText: result?.text ?? "",
            toolCalls: finished.length,
            calls: [],
            activatedTools: [],
            requestedTools: finished.map((event) => event.toolName),
          });
        }
      },
    };
  };
  async function errorName(task: Promise<unknown>) {
    try {
      await task;
      return "none";
    } catch (error) {
      return error instanceof Error ? error.name : "unknown";
    }
  }
  const terminalEvents = () =>
    events.filter((event) => event.type === "run_finished" || event.type === "run_failed").length;
  async function exercise() {
    if (["model-budget", "batch-budget", "total-tool-budget", "result-budget"].includes(fault)) {
      const options =
        fault === "model-budget"
          ? { maxModelCalls: 3 }
          : fault === "total-tool-budget"
            ? { maxToolCalls: 1 }
            : fault === "batch-budget"
              ? { maxToolCalls: 1 }
              : { maxRunToolResultChars: 256 };
      const agent = createAgent(
        (round) =>
          fault === "model-budget" || fault === "total-tool-budget"
            ? batch(`call-${round}`)
            : batch("one", "two"),
        options,
      );
      const result = await agent.run("fixture-input");
      const expectedEffects = fault === "model-budget" ? 2 : fault === "total-tool-budget" ? 1 : 0;
      check(
        "STOP_REASON",
        result.status,
        fault === "model-budget"
          ? "max_model_calls"
          : fault === "result-budget"
            ? "max_tool_result_chars"
            : "max_tool_calls",
      );
      check("BUSINESS_EXECUTIONS", effects, expectedEffects);
      check("COMPLETED_TOOL_COUNT", result.toolCalls, expectedEffects);
      check(
        "BOUNDED_MODEL_REQUESTS",
        requests.length,
        fault === "batch-budget" || fault === "result-budget"
          ? 1
          : fault === "model-budget"
            ? 3
            : 2,
      );
    } else if (fault === "result-pairing" || fault === "context-budget") {
      const agent = createAgent(
        (round) => (round === 1 ? batch("one", "two") : final),
        fault === "result-pairing"
          ? { maxRunToolResultChars: 512, toolResultBudget: { maxOutputChars: 2048 } }
          : { maxEstimatedInputTokens: 2000 },
        () => "数据".repeat(5000),
      );
      const result = await agent.run("fixture-input");
      const results = result.messages.filter((message) => message.role === "tool");
      check("COMPLETED", result.status, "completed");
      check("TOOL_ID_PAIRING", results.map((message) => message.toolCallId).join(","), "one,two");
      const payloads = results.map((message) => JSON.parse(message.content));
      if (fault === "result-pairing") {
        check(
          "VALID_BOUNDED_RESULTS",
          results.reduce((sum, message) => sum + message.content.length, 0) <= 512,
          true,
        );
        check(
          "TRUNCATION_EXPLICIT",
          payloads.every((value) => value.error?.code === "TOOL_RESULT_TRUNCATED"),
          true,
        );
      } else {
        check(
          "OMISSION_EXPLICIT",
          payloads.some((value) => value.omittedForContext === true),
          true,
        );
        check(
          "OMISSION_PRESERVES_SUCCESS",
          payloads.some((value) => value.omittedForContext === true && value.ok === true),
          true,
        );
      }
      check("MODEL_CONTINUED_ONCE", requests.length, 2);
    } else if (fault === "model-timeout" || fault === "model-cancel") {
      const late = pending<ModelResponse>();
      const started = pending<void>();
      const controller = new AbortController();
      const agent = createAgent(
        () => {
          started.resolve();
          return late.promise;
        },
        { modelTimeoutMs: fault === "model-timeout" ? 15 : 500 },
      );
      const task = agent.run("fixture-input", [], { signal: controller.signal });
      // 先监听失败，避免刻意超时的 Promise 在等待屏障时成为未处理拒绝。
      const outcome = task.then(
        (value) => value.status,
        (error: unknown) => (error instanceof Error ? error.name : "unknown"),
      );
      await raceWithAbort(started.promise, watchdog.signal);
      if (fault === "model-cancel") controller.abort();
      check(
        "TERMINAL_OUTCOME",
        await outcome,
        fault === "model-timeout" ? "ModelTimeoutError" : "cancelled",
      );
      const snapshot = JSON.stringify(events);
      late.resolve(batch("late-call"));
      await setImmediate();
      check("LATE_CALL_NOT_EXECUTED", effects, 0);
      check("TERMINAL_TRACE_IMMUTABLE", JSON.stringify(events) === snapshot, true);
      check("NO_AUTOMATIC_MODEL_RETRY", requests.length, 1);
    } else if (fault === "tool-timeout" || fault === "tool-cancel") {
      const late = pending<string>();
      const started = pending<void>();
      const controller = new AbortController();
      const agent = createAgent(
        (round) =>
          round === 1 ? (fault === "tool-cancel" ? batch("slow", "never") : batch("slow")) : final,
        { toolTimeoutMs: fault === "tool-timeout" ? 15 : 500 },
        () => {
          started.resolve();
          return late.promise;
        },
      );
      const task = agent.run("fixture-input", [], { signal: controller.signal });
      await raceWithAbort(started.promise, watchdog.signal);
      if (fault === "tool-cancel") controller.abort();
      const result = await task;
      check("STOP_REASON", result.status, fault === "tool-cancel" ? "cancelled" : "completed");
      if (fault === "tool-timeout") {
        const message = result.messages.find((message) => message.role === "tool");
        check(
          "TIMEOUT_RESULT",
          message ? (JSON.parse(message.content!).error?.code ?? "none") : "missing",
          "TOOL_TIMEOUT",
        );
      }
      const snapshot = JSON.stringify({ events, messages: result.messages });
      late.resolve("late-success");
      await setImmediate();
      check("NO_RETRY_OR_REMAINING_EXECUTION", effects, 1);
      check(
        "LATE_SUCCESS_IGNORED",
        JSON.stringify({ events, messages: result.messages }) === snapshot,
        true,
      );
    } else if (["duplicate-id", "empty-batch", "exposure", "duplicate-batch"].includes(fault)) {
      const agent = createAgent(
        () =>
          fault === "empty-batch"
            ? batch()
            : fault === "duplicate-batch"
              ? batch("same", "same")
              : fault === "exposure"
                ? { type: "tool_calls", calls: [toolCall("visible"), toolCall("hidden", "hidden")] }
                : batch("same"),
        fault === "exposure"
          ? {
              toolExposure: {
                discovery: { discover: async () => [] },
                alwaysVisibleToolNames: ["probe"],
              },
            }
          : {},
      );
      check(
        "PROTOCOL_FAILURE",
        await errorName(agent.run("fixture-input")),
        fault === "exposure" ? "ToolNotExposedError" : "Error",
      );
      check("EXECUTION_BEFORE_REJECTION", effects, fault === "duplicate-id" ? 1 : 0);
      check(
        "FAILURE_STAGE",
        events.filter((event) => event.type === "run_failed").at(-1)?.stage ?? "none",
        "protocol",
      );
    } else if (fault === "invalid-json") {
      const agent = createAgent((round) =>
        round === 1 ? { type: "tool_calls", calls: [toolCall("invalid", "probe", "{")] } : final,
      );
      const result = await agent.run("fixture-input");
      const message = result.messages.find((message) => message.role === "tool");
      check(
        "ERROR_RESULT",
        message ? (JSON.parse(message.content!).error?.code ?? "none") : "missing",
        "INVALID_JSON",
      );
      check("NO_BUSINESS_EXECUTION", effects, 0);
      check("MODEL_CAN_RECOVER", result.status, "completed");
    } else if (fault === "invalid-context" || fault === "input-budget") {
      const agent = createAgent(
        () => final,
        fault === "input-budget" ? { maxEstimatedInputTokens: 400 } : {},
      );
      const history: AgentMessage[] =
        fault === "invalid-context"
          ? [
              { role: "user", content: "old" },
              { role: "assistant", content: null, toolCalls: [toolCall("orphan")] },
            ]
          : [];
      check(
        "CONTEXT_FAILURE",
        await errorName(
          agent.run(fault === "input-budget" ? "超长".repeat(1000) : "fixture-input", history),
        ),
        fault === "input-budget" ? "ContextBudgetExceededError" : "Error",
      );
      check("NO_MODEL_REQUEST", requests.length, 0);
      check("NO_BUSINESS_EXECUTION", effects, 0);
      check(
        "FAILURE_STAGE",
        events.filter((event) => event.type === "run_failed").at(-1)?.stage ?? "none",
        "context",
      );
    } else if (fault === "compaction-timeout" || fault === "compaction-cancel") {
      const late = pending<string>();
      const started = pending<void>();
      const controller = new AbortController();
      const compactor = new ContextCompactor(
        {
          summarize: async () => {
            started.resolve();
            return late.promise;
          },
        },
        { maxEstimatedInputTokens: 2000, triggerRatio: 0.01, keepRecentTurns: 1 },
      );
      const agent = createAgent(() => final, {
        compactor,
        modelTimeoutMs: fault === "compaction-timeout" ? 15 : 500,
      });
      const task = agent.run(
        "fixture-input",
        [
          { role: "user", content: "old-input" },
          { role: "assistant", content: "old-answer" },
        ],
        { signal: controller.signal },
      );
      await raceWithAbort(started.promise, watchdog.signal);
      if (fault === "compaction-cancel") controller.abort();
      const result = await task;
      check(
        "TERMINAL_OUTCOME",
        result.status,
        fault === "compaction-timeout" ? "completed" : "cancelled",
      );
      check("MODEL_REQUEST_COUNT", requests.length, fault === "compaction-timeout" ? 1 : 0);
      if (fault === "compaction-timeout")
        check(
          "COMPACTION_TIMEOUT_OBSERVED",
          events.some(
            (event) =>
              event.type === "compaction_failed" && event.errorType === "ModelTimeoutError",
          ),
          true,
        );
      const snapshot = JSON.stringify({ events, context: result.contextState });
      late.resolve("late-summary-must-not-commit");
      await setImmediate();
      check(
        "LATE_SUMMARY_IGNORED",
        JSON.stringify({ events, context: result.contextState }) === snapshot,
        true,
      );
    } else if (fault === "discovery-timeout" || fault === "discovery-budget") {
      const late = pending<readonly string[]>();
      let searches = 0;
      const agent = createAgent(
        (round) =>
          round === (fault === "discovery-timeout" ? 2 : 4)
            ? final
            : {
                type: "tool_calls",
                calls: [toolCall(`search-${round}`, "searchTools", '{"query":"fixture"}')],
              },
        {
          toolExposure: {
            discovery: {
              discover: async () => {
                searches++;
                return fault === "discovery-timeout" ? late.promise : [];
              },
            },
            agenticSearch: { maxInitialTools: 0, maxSearchCallsPerRun: 2, searchTimeoutMs: 15 },
          },
        },
      );
      const result = await agent.run("fixture-input");
      const last = result.messages.filter((message) => message.role === "tool").at(-1);
      check(
        "SEARCH_ERROR",
        last ? (JSON.parse(last.content).error?.code ?? "none") : "missing",
        fault === "discovery-timeout" ? "TOOL_DISCOVERY_FAILED" : "TOOL_SEARCH_LIMIT",
      );
      check("BOUNDED_DISCOVERY_CALLS", searches, fault === "discovery-timeout" ? 1 : 2);
      check("MODEL_CAN_RECOVER", result.status, "completed");
      const snapshot = JSON.stringify({ events, active: result.activeToolNames });
      late.resolve(["probe"]);
      await setImmediate();
      check(
        "LATE_DISCOVERY_IGNORED",
        JSON.stringify({ events, active: result.activeToolNames }) === snapshot,
        true,
      );
      check("BUSINESS_TOOL_NOT_EXECUTED", effects, 0);
    } else {
      const started = pending<void>();
      const late = pending<string>();
      const controller = new AbortController();
      const agent = createAgent(
        (round) =>
          round === 1
            ? final
            : fault === "session-budget"
              ? round <= 3
                ? batch(`budget-${round}`)
                : final
              : fault === "session-failure"
                ? round <= 3
                  ? batch("reused")
                  : final
                : round === 2
                  ? batch("done", "pending", "never")
                  : final,
        fault === "session-budget" ? { maxModelCalls: 2 } : {},
        () => {
          if (fault === "session-cancel" && effects === 2) {
            started.resolve();
            return late.promise;
          }
          return "fixture-data";
        },
      );
      const session = new SilverLifeSession(agent, new WorkflowRegistry(), new WorkflowHandoff());
      check("FIRST_TURN_COMMITTED", (await session.handle("committed-input")).status, "completed");
      const task = session.handle("interrupted-input", { signal: controller.signal });
      if (fault === "session-cancel") {
        await raceWithAbort(started.promise, watchdog.signal);
        controller.abort();
      }
      const stopped = await task;
      check(
        "STOP_REASON",
        stopped.status,
        fault === "session-cancel"
          ? "cancelled"
          : fault === "session-failure"
            ? "failed"
            : "max_model_calls",
      );
      late.resolve("late-success");
      await setImmediate();
      const before = effects;
      check("NEXT_TURN_COMPLETED", (await session.handle("next-input")).status, "completed");
      const next = requests.at(-1)!;
      check(
        "COMMITTED_HISTORY_PRESERVED",
        next.some((message) => message.role === "user" && message.content === "committed-input"),
        true,
      );
      check(
        "PARTIAL_HISTORY_EXCLUDED",
        next.some((message) => message.role === "user" && message.content === "interrupted-input"),
        false,
      );
      check("NO_TOOL_REPLAY_ON_CONTINUATION", effects, before);
    }
    check("ONE_TERMINAL_EVENT_PER_RUN", terminalEvents(), turns.length);
  }
  try {
    await raceWithAbort(exercise(), watchdog.signal);
  } catch {
    failure = watchdog.signal.aborted ? "FAULT_CASE_WATCHDOG" : "FAULT_CASE_EXCEPTION";
  } finally {
    watchdog.abort();
    clearTimeout(watchdogTimer);
    for (const settle of cleanup) settle();
    await setImmediate();
  }
  usage.totalLatencyMs = performance.now() - startedAt;
  return {
    turns,
    messages: lastMessages,
    discoveries: [],
    usage: usage.snapshot(),
    checks,
    ...(failure ? { failure } : {}),
  };
}

export function runRuntimeReliability(
  options: Pick<EvalRunnerOptions, "caseIds" | "timeoutMs" | "onCase"> = {},
) {
  return runEvaluation(runtimeFaultDataset, {
    ...options,
    mode: "offline",
    strategies: ["all-tools"],
    metadata: {
      suite: "runtime-reliability",
      model: "scripted-fault-provider-v1",
      embeddingModel: "none",
    },
    judge: (_expected, execution) => judgeRuntimeFault(execution),
    createEnvironment: async () => ({
      setupUsage: new UsageRecorder().snapshot(),
      execute: async (test, timeoutMs) =>
        executeRuntimeFault(test.params.fault as Fault, timeoutMs),
      close: async () => {},
    }),
  });
}
