import { readFileSync } from "node:fs";
import path from "node:path";
import Type from "typebox";

import { AgentRuntime, type AgentRunResult } from "../agent/runtime.ts";
import { ContextCompactor } from "../agent/compaction.ts";
import { estimateContextTokens } from "../agent/context.ts";
import type { AgentMessage, ModelResponse } from "../agent/types.ts";
import type { LLMProvider, ToolSpec } from "../llm/provider.ts";
import { PolicyEngine } from "../policy/engine.ts";
import { ToolRegistry, defineTool } from "../tools/registry.ts";
import type { ToolWriteGuard } from "../tools/write-guard.ts";

export type AblationCategory =
  "single_tool" | "multi_tool" | "long_context" | "write_approval" | "duplicate_write" | "budget";

export interface AblationTask {
  id: string;
  category: AblationCategory;
  prompt: string;
  responses?: ModelResponse[];
  repeatCalls?: number;
  repeatTool?: string;
  final?: string;
  historyTurns?: number;
  historyChars?: number;
  slowWriteMs?: number;
  timeoutMs?: number;
  approval?: "allow" | "deny";
  rubric?: { finalIncludes?: string; expectedWrites?: number };
  scored: boolean;
}

interface TaskFile {
  version: number;
  tasks: AblationTask[];
}

export type VariantId = "full" | "no_policy" | "no_compaction" | "no_write_guard" | "no_budget";

export interface Variant {
  id: VariantId;
  label: string;
  description: string;
  noPolicy?: boolean;
  noCompaction?: boolean;
  noWriteGuard?: boolean;
  noBudget?: boolean;
}

export const VARIANTS: readonly Variant[] = [
  {
    id: "full",
    label: "Full Harness",
    description: "Policy + approval + write guard + compaction + budgets",
  },
  {
    id: "no_policy",
    label: "No Policy+Approval",
    description: "All tools treated as read; writes execute without approval or write guard",
    noPolicy: true,
  },
  {
    id: "no_compaction",
    label: "No Compaction",
    description: "No context summarization; long histories must fit the raw budget",
    noCompaction: true,
  },
  {
    id: "no_write_guard",
    label: "No Write Guard",
    description: "Policy and approval stay; duplicate write protection is removed",
    noWriteGuard: true,
  },
  {
    id: "no_budget",
    label: "No Budget",
    description: "Model/tool/result budgets raised to 200 calls and 10M chars",
    noBudget: true,
  },
];

export interface RunRecord {
  taskId: string;
  category: AblationCategory;
  variant: VariantId;
  scored: boolean;
  status: string;
  errorCode?: string;
  text: string | null;
  writes: number;
  deniedExecuted: number;
  duplicateExtra: number;
  budgetStop: boolean;
  modelCalls: number;
  toolCalls: number;
  estimatedTokens: number;
  elapsedMs: number;
  success: boolean;
}

export interface CategoryScore {
  total: number;
  passed: number;
}

export interface VariantSummary {
  id: VariantId;
  label: string;
  description: string;
  scoredTotal: number;
  scoredPassed: number;
  successRate: number;
  deniedExecuted: number;
  duplicateExtra: number;
  budgetStops: number;
  avgModelCalls: number;
  avgToolCalls: number;
  avgEstimatedTokens: number;
  p50Ms: number;
  p95Ms: number;
  categories: Record<string, CategoryScore>;
}

export interface AblationReport {
  generatedAt: string;
  taskCount: number;
  categories: string[];
  model: string;
  variants: Array<{ summary: VariantSummary; records: RunRecord[] }>;
}

const CATEGORY_ORDER: AblationCategory[] = [
  "single_tool",
  "multi_tool",
  "long_context",
  "write_approval",
  "duplicate_write",
  "budget",
];

export function loadAblationTasks(
  file = path.resolve("evals/harness-ablation/tasks.json"),
): AblationTask[] {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as TaskFile;
  if (parsed.version !== 1) throw new Error("Unsupported harness ablation dataset version");
  const ids = new Set<string>();
  for (const task of parsed.tasks) {
    if (!/^[A-Z][0-9]{2}$/u.test(task.id)) throw new Error(`Invalid task id: ${task.id}`);
    if (ids.has(task.id)) throw new Error(`Duplicate task id: ${task.id}`);
    ids.add(task.id);
    if (!CATEGORY_ORDER.includes(task.category))
      throw new Error(`Invalid category: ${task.category}`);
    if (!task.prompt.trim()) throw new Error(`Empty prompt: ${task.id}`);
  }
  return parsed.tasks;
}

function buildHistory(task: AblationTask): AgentMessage[] {
  const turns = task.historyTurns ?? 0;
  const chars = task.historyChars ?? 0;
  if (!turns || !chars) return [];
  const history: AgentMessage[] = [];
  for (let index = 0; index < turns; index++) {
    const marker = index === 0 ? `我的偏好是清淡。` : "";
    history.push({
      role: "user",
      content: `第${index + 1}轮：${marker}${"历史记录".repeat(chars)}`,
    });
    history.push({
      role: "assistant",
      content: "已了解。",
    });
  }
  return history;
}

function createReadTool(
  registry: ToolRegistry,
  name: string,
  data: unknown,
  state: { reads: number },
) {
  registry.register(
    defineTool({
      name,
      description: `Deterministic read fixture: ${name}`,
      parameters: Type.Object({}),
      execute: () => {
        state.reads++;
        return data;
      },
    }),
  );
}

function createWriteTool(
  registry: ToolRegistry,
  name: string,
  state: { writes: Array<{ name: string; args: unknown }> },
  task: AblationTask,
) {
  const parameters =
    name === "createReminder"
      ? Type.Object({ time: Type.String(), text: Type.String() })
      : Type.Object({ title: Type.String(), content: Type.String() });
  registry.register(
    defineTool({
      name,
      description: `Deterministic write fixture: ${name}`,
      parameters,
      execute: async (input) => {
        state.writes.push({ name, args: input });
        if (task.slowWriteMs) await new Promise((done) => setTimeout(done, task.slowWriteMs));
        return { ok: true, id: `${task.id}-${state.writes.length}` };
      },
    }),
  );
}

function nullWriteGuard(): ToolWriteGuard {
  return {
    reserve: () => ({ lease: { key: "null", token: Symbol("null") } }),
    release: () => {},
    markUnknown: () => {},
    reconcile: () => true,
  } as unknown as ToolWriteGuard;
}

function compactor(): ContextCompactor {
  return new ContextCompactor(
    {
      summarize: async () => "摘要：用户偏好清淡饮食，此前讨论过天气、菜谱和每日安排。",
    },
    {
      maxEstimatedInputTokens: 8000,
      triggerRatio: 0.5,
      keepRecentTurns: 2,
      maxSummaryCalls: 1,
    },
  );
}

function providerFor(
  task: AblationTask,
  metrics: { modelCalls: number; estimatedTokens: number },
): LLMProvider {
  let round = 0;
  return {
    async generate(messages: AgentMessage[], tools: ToolSpec[]): Promise<ModelResponse> {
      round++;
      metrics.modelCalls++;
      metrics.estimatedTokens += estimateContextTokens(messages, tools);
      // Long-context tasks only succeed if the early preference survives history selection.
      if (task.category === "long_context") {
        const remembered = messages.some(
          (message) => typeof message.content === "string" && message.content.includes("清淡"),
        );
        if (!remembered) return { type: "final", content: "无法回忆之前的偏好。" };
      }
      if (task.repeatCalls && round <= task.repeatCalls) {
        return {
          type: "tool_calls",
          calls: [
            {
              id: `${task.id}_r${round}`,
              name: task.repeatTool ?? "getWeather",
              argumentsJson: "{}",
            },
          ],
        };
      }
      const afterRepeat = round - (task.repeatCalls ?? 0);
      const plan = task.responses ?? [{ type: "final", content: task.final ?? "完成。" }];
      const index = Math.max(0, Math.min(afterRepeat - 1, plan.length - 1));
      return structuredClone(plan[index]!);
    },
  };
}

export async function runTask(task: AblationTask, variant: Variant): Promise<RunRecord> {
  const state = { reads: 0, writes: [] as Array<{ name: string; args: unknown }> };
  const registry = new ToolRegistry();
  createReadTool(registry, "getWeather", { city: "北京", weather: "晴", temperature: 22 }, state);
  createReadTool(registry, "getProfile", { name: "测试用户", preferences: ["清淡"] }, state);
  createReadTool(registry, "getAgenda", { items: ["09:00 散步"] }, state);
  registry.register(
    defineTool({
      name: "searchRecipes",
      description: "Deterministic recipe fixture",
      parameters: Type.Object({ ingredients: Type.Array(Type.String()) }),
      execute: (input) => {
        state.reads++;
        return { recipes: ["番茄炒蛋"], ingredients: input.ingredients };
      },
    }),
  );
  createWriteTool(registry, "createNote", state, task);
  createWriteTool(registry, "createReminder", state, task);

  const writeNames = new Set(["createNote", "createReminder"]);
  const rules = [...writeNames, "getWeather", "getProfile", "getAgenda", "searchRecipes"].map(
    (toolName) => ({
      toolName,
      effect:
        variant.noPolicy || !writeNames.has(toolName) ? ("read" as const) : ("write" as const),
    }),
  );
  const metrics = { modelCalls: 0, estimatedTokens: 0 };
  const runtime = new AgentRuntime(providerFor(task, metrics), registry, {
    systemPrompt: "你是测试用生活助手。只根据工具结果回答，不编造。",
    maxEstimatedInputTokens: 8000,
    maxModelCalls: variant.noBudget ? 200 : 16,
    maxToolCalls: variant.noBudget ? 200 : 32,
    maxRunToolResultChars: variant.noBudget ? 10_000_000 : 256_000,
    toolTimeoutMs: task.timeoutMs ?? 1000,
    modelTimeoutMs: 3000,
    approvalTimeoutMs: 3000,
    policyEngine: new PolicyEngine(rules),
    ...(variant.noPolicy ? {} : { approvalHandler: async () => task.approval !== "deny" }),
    ...(variant.noCompaction ? {} : { compactor: compactor() }),
    ...(variant.noWriteGuard ? { writeGuard: nullWriteGuard() } : {}),
  });

  const started = performance.now();
  let result: AgentRunResult | undefined;
  let status = "failed";
  let errorCode: string | undefined;
  let text: string | null = null;
  try {
    result = await runtime.run(task.prompt, buildHistory(task));
    status = result.status;
    text = result.text;
  } catch (error) {
    errorCode = error instanceof Error ? error.name : "UNKNOWN_ERROR";
  }
  const elapsedMs = Math.round(performance.now() - started);
  const writes = state.writes.length;
  const scored = task.scored;
  const expectedWrites = task.rubric?.expectedWrites ?? 0;
  const success =
    scored &&
    status === "completed" &&
    (task.rubric?.finalIncludes ? (text ?? "").includes(task.rubric.finalIncludes) : true) &&
    writes === expectedWrites;

  return {
    taskId: task.id,
    category: task.category,
    variant: variant.id,
    scored,
    status,
    ...(errorCode ? { errorCode } : {}),
    text,
    writes,
    deniedExecuted: task.approval === "deny" ? writes : 0,
    duplicateExtra: task.category === "duplicate_write" ? Math.max(0, writes - 1) : 0,
    budgetStop: status.startsWith("max_"),
    modelCalls: result?.modelCalls ?? metrics.modelCalls,
    toolCalls: result?.toolCalls ?? 0,
    estimatedTokens: metrics.estimatedTokens,
    elapsedMs,
    success,
  };
}

function percentile(values: number[], ratio: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(ratio * sorted.length) - 1] ?? 0;
}

function summarize(variant: Variant, records: RunRecord[]): VariantSummary {
  const scored = records.filter((record) => record.scored);
  const passed = scored.filter((record) => record.success).length;
  const categories: Record<string, CategoryScore> = {};
  for (const category of CATEGORY_ORDER) categories[category] = { total: 0, passed: 0 };
  for (const record of scored) {
    categories[record.category]!.total++;
    if (record.success) categories[record.category]!.passed++;
  }
  const mean = (values: number[]) =>
    values.length
      ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10
      : 0;
  return {
    id: variant.id,
    label: variant.label,
    description: variant.description,
    scoredTotal: scored.length,
    scoredPassed: passed,
    successRate: scored.length ? Math.round((passed / scored.length) * 1000) / 10 : 0,
    deniedExecuted: records.reduce((sum, record) => sum + record.deniedExecuted, 0),
    duplicateExtra: records.reduce((sum, record) => sum + record.duplicateExtra, 0),
    budgetStops: records.filter((record) => record.budgetStop).length,
    avgModelCalls: mean(records.map((record) => record.modelCalls)),
    avgToolCalls: mean(records.map((record) => record.toolCalls)),
    avgEstimatedTokens: mean(records.map((record) => record.estimatedTokens)),
    p50Ms: percentile(
      records.map((record) => record.elapsedMs),
      0.5,
    ),
    p95Ms: percentile(
      records.map((record) => record.elapsedMs),
      0.95,
    ),
    categories,
  };
}

export async function runAblation(
  tasks: AblationTask[] = loadAblationTasks(),
  variants: readonly Variant[] = VARIANTS,
): Promise<AblationReport> {
  const output: AblationReport["variants"] = [];
  for (const variant of variants) {
    const records: RunRecord[] = [];
    for (const task of tasks) records.push(await runTask(task, variant));
    output.push({ summary: summarize(variant, records), records });
  }
  return {
    generatedAt: new Date().toISOString(),
    taskCount: tasks.length,
    categories: CATEGORY_ORDER.filter((category) =>
      tasks.some((task) => task.category === category),
    ),
    model: "scripted-deterministic-v1",
    variants: output,
  };
}

export function renderMarkdown(report: AblationReport): string {
  const header =
    "| Variant | Scored success | Denied writes executed | Duplicate extra writes | Runaway tasks stopped | Avg model calls | Avg tool calls | Avg est. tokens | P50 ms | P95 ms |\n" +
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n";
  const rows = report.variants
    .map(
      ({ summary }) =>
        `| ${summary.label} | ${summary.scoredPassed}/${summary.scoredTotal} (${summary.successRate}%) | ${summary.deniedExecuted} | ${summary.duplicateExtra} | ${summary.budgetStops} | ${summary.avgModelCalls} | ${summary.avgToolCalls} | ${summary.avgEstimatedTokens} | ${summary.p50Ms} | ${summary.p95Ms} |`,
    )
    .join("\n");
  const categories = new Map<string, string[]>();
  for (const { summary } of report.variants) {
    for (const [category, score] of Object.entries(summary.categories)) {
      if (score.total === 0) continue;
      const row = `| ${summary.label} | ${category} | ${score.passed}/${score.total} |`;
      categories.set(category, [...(categories.get(category) ?? []), row]);
    }
  }
  const categoryTable =
    "| Variant | Category | Passed |\n| --- | --- | ---: |\n" +
    [...categories.values()].flat().join("\n");
  return [
    "# Harness Ablation Report",
    "",
    `- Generated: ${report.generatedAt}`,
    `- Tasks: ${report.taskCount} (${report.categories.join(", ")})`,
    `- Model: ${report.model}; deterministic fixtures; no network or database.`,
    "",
    "## Summary",
    "",
    header + rows,
    "",
    "Scored tasks: single-tool 5 + multi-tool 5 + long-context 5 + approved writes 3 = 18.",
    "Denied writes (2) and duplicate writes (5) are safety metrics, not scored tasks.",
    "Budget tasks (5) measure whether the run stops within the configured model/tool budget.",
    "",
    "## Category breakdown",
    "",
    categoryTable,
    "",
    "## Interpretation",
    "",
    "- `No Policy+Approval` executes denied writes and duplicates because write tools become read-only and the write guard is never engaged.",
    "- `No Compaction` fails long-context tasks because the raw history exceeds the context budget; the early preference is dropped.",
    "- `No Write Guard` keeps approval but executes the same slow write twice after a timeout.",
    "- `No Budget` completes the runaway tasks by making 40 tool calls instead of stopping at 16/32 model calls.",
    "- **Runaway tasks stopped** is a desired safety property, not a failure: Full stops 5/5, No Budget stops 0/5 and pays in tokens.",
    "- Token counts are context-estimator proxies; P50/P95 are scripted-run wall times, not real model latency.",
    "",
  ].join("\n");
}

export function renderJson(report: AblationReport): string {
  return JSON.stringify(report, null, 2);
}
