import type { BusinessData } from "../../domains/results.ts";
import type { InvariantCheck, EvalReport, RunUsage } from "../types.ts";

export const DIMENSIONS = [
  "completion",
  "constraints",
  "grounding",
  "consistency",
  "readability",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type AnswerMode = "offline" | "model" | "live";
export interface AnswerCase {
  id: string;
  category: "food" | "travel";
  turns: string[];
  fixture: "normal" | "no_match" | "partial" | "injection" | "route_error";
}
export interface AnswerExpectation {
  id: string;
  outcome:
    "menu" | "recipes" | "route" | "place_choices" | "clarification" | "no_match" | "failure";
  peopleCount?: number;
  preferences?: string[];
  mode?: "walking" | "transit" | "driving";
  origin?: string;
  destination?: string;
  partial?: boolean;
  departureDate?: string;
  departureTime?: string;
  maxMcpCalls: number;
}
export interface EvidenceItem {
  id: string;
  kind: "input" | "answer" | "source" | "tool_result" | "card";
  text: string;
  sha256: string;
  truncated: boolean;
}
export interface AnswerSnapshot {
  evidence: EvidenceItem[];
  cards: BusinessData[];
  requestedTools: string[];
  remoteCalls: { name: string; args: Record<string, unknown>; ok: boolean }[];
  statuses: string[];
  duplicateMcpCalls: number;
  metrics: { modelCalls: number; toolCalls: number; mcpCalls: number; elapsedMs: number };
  captureIncomplete: boolean;
}
export interface EvidenceQuote {
  id: string;
  quote: string;
}
export interface DimensionScore {
  score: 0 | 1 | 2 | null;
  reason: string;
  evidence: EvidenceQuote[];
}
export interface JudgeResult {
  status: "graded" | "skipped" | "timeout" | "invalid" | "error";
  dimensions?: Record<Dimension, DimensionScore>;
  critical?: { code: string; reason: string; evidence: EvidenceQuote[] }[];
  total: number | null;
  passed: boolean | null;
  elapsedMs: number;
  usage?: RunUsage;
}
export interface HumanReview {
  runId: string;
  rowId: string;
  evidenceHash: string;
  reviewer: string;
  verdict: "pass" | "fail" | "uncertain";
  reason: string;
  scores: Record<Dimension, 0 | 1 | 2 | null>;
}
export interface AnswerRow {
  id: string;
  caseId: string;
  trial: number;
  category: AnswerCase["category"];
  checks: InvariantCheck[];
  rulesPassed: boolean;
  snapshot: AnswerSnapshot;
  evidenceHash: string;
  judge: JudgeResult;
  reviewSelected: boolean;
  human?: HumanReview;
}
export interface AnswerReport {
  version: 1;
  runId: string;
  generatedAt: string;
  mode: AnswerMode;
  datasetHash: string;
  sourceHash: string;
  sourceUnchanged: boolean;
  rubricVersion: string;
  model: string;
  judgeModel: string | null;
  repetitions: number;
  execution: EvalReport;
  rows: AnswerRow[];
}
