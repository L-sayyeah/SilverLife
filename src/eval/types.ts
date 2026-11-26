import type { AgentMessage } from "../agent/types.ts";

export const EVAL_STRATEGIES = ["all-tools", "embedding", "reranked-agentic"] as const;
export type EvalStrategy = (typeof EVAL_STRATEGIES)[number];
export type EvalMode = "offline" | "live";
export const EVAL_SCENARIOS = [
  "weather",
  "ip",
  "geo",
  "poi",
  "walking",
  "bicycling",
  "driving",
  "transit",
  "around",
  "weather-walking",
  "greeting",
  "missing-origin",
  "approval-denied",
  "unavailable",
  "remote-error",
  "oversized",
  "switch-transit",
  "repeat-geo",
  "refresh-geo",
  "runtime-fault",
  "tool-safety-fault",
  "workflow-memory-fault",
  "context-injection-fault",
  "observability-fault",
  "core-services",
  "intent-routing",
  "answer-quality",
] as const;
export type EvalScenario = (typeof EVAL_SCENARIOS)[number];

export interface EvalCase {
  id: string;
  category: string;
  scenario: EvalScenario;
  turns: string[];
  params: Record<string, string>;
  modes: EvalMode[];
}

export interface ToolRequirement {
  anyOf: string[];
  minCalls: number;
  outcome: "success" | "error";
  errorCode?: string;
}

export interface EvalExpectation {
  id: string;
  required: ToolRequirement[];
  allowedTools: string[];
  before: Array<{ anyOf: string[]; then: string }>;
  finalPattern: string;
  noTools?: boolean;
  secondTurn?: { maxSearchCalls: number; maxGeoCalls: number; maxCacheHits?: number };
}

export interface EvalDataset {
  version: 1;
  cases: EvalCase[];
  expected: Map<string, EvalExpectation>;
}

export interface RunUsage {
  agentModelCalls: number;
  rerankerModelCalls: number;
  embeddingCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  embeddingInputTokens: number | null;
  estimatedInputTokens: number;
  observedTokenCalls: number;
  discoveryLatencyMs: number;
  totalLatencyMs: number;
}

export interface DiscoveryObservation {
  candidates: string[];
  selected: string[];
  reranked: boolean;
}

export interface ToolObservation {
  name: string;
  args: unknown;
  ok: boolean;
  businessValid: boolean;
  locations: string[];
  errorCode?: string;
  cached: boolean;
}

export interface EvalTurn {
  status: string;
  finalText: string;
  toolCalls: number;
  calls: ToolObservation[];
  activatedTools: string[];
  requestedTools: string[];
}

export interface EvalResult {
  caseId: string;
  category: string;
  strategy: EvalStrategy;
  mode: EvalMode;
  passed: boolean;
  failures: string[];
  usage: RunUsage;
  toolCalls: number;
  turns: EvalTurn[];
  discoveries: DiscoveryObservation[];
  recallAt3: number | null;
  recallAt5: number | null;
  rerankerHitRate: number | null;
  activationRecall: number | null;
  selectionCorrect: boolean;
  /** 确定性故障评测保留逐项不变量证据；不代表真实模型成功率。 */
  checks?: InvariantCheck[];
  serviceMetrics?: CoreServiceMetric[];
}

export interface EvalSummary {
  strategy: EvalStrategy;
  cases: number;
  taskSuccessRate: number;
  recallAt3: number | null;
  recallAt5: number | null;
  rerankerHitRate: number | null;
  activationRecall: number | null;
  toolSelectionAccuracy: number;
  meanToolCalls: number;
  meanAgentModelCalls: number;
  meanRerankerModelCalls: number;
  meanEmbeddingCalls: number;
  meanEstimatedInputTokens: number;
  actualInputTokens: number | null;
  actualOutputTokens: number | null;
  actualEmbeddingInputTokens: number | null;
  tokenUsageCoverage: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  meanDiscoveryLatencyMs: number;
}

export interface EvalReport {
  version: 1;
  mode: EvalMode;
  datasetVersion: 1;
  datasetHash: string;
  generatedAt: string;
  model: string;
  embeddingModel: string;
  setupUsage: Partial<Record<EvalStrategy, RunUsage>>;
  skippedCaseIds: string[];
  summaries: EvalSummary[];
  results: EvalResult[];
  suite?:
    | "runtime-reliability"
    | "tool-policy-safety"
    | "workflow-memory-reliability"
    | "context-injection"
    | "observability"
    | "core-services"
    | "intent-routing"
    | "answer-quality";
}

export interface InvariantCheck {
  id: string;
  passed: boolean;
  expected: string | number | boolean;
  actual: string | number | boolean;
}

export interface EvalExecution {
  turns: EvalTurn[];
  usage: RunUsage;
  discoveries: DiscoveryObservation[];
  messages: AgentMessage[];
  failure?: string;
  checks?: InvariantCheck[];
  serviceMetrics?: CoreServiceMetric[];
}
export interface CoreServiceMetric {
  modelCalls: number;
  searchCalls: number;
  toolCalls: number;
  mcpAttempts: number;
  elapsedMs: number;
  firstFeedbackMs: number | null;
  historyQueries: number;
  duplicateMcpCalls: number;
}
