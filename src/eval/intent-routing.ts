import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { Compile } from "typebox/compile";
import type { RoutingContext, RoutingDecision, RoutingTask } from "../routing/types.ts";
import { routeInput } from "../routing/router.ts";
import type { EvalDataset, EvalExecution, InvariantCheck } from "./types.ts";

type JsonObject = Record<string, unknown>;
export interface IntentCase {
  id: string;
  category: string;
  family: string;
  split: "development" | "validation" | "test";
  fixture: string;
  input: string;
  event?: {
    type: "form_submit" | "place_select" | "action_confirm";
    target: string;
    revision: number;
    values?: Record<string, string>;
    originId?: string;
    destinationId?: string;
  };
}
export interface IntentExpected {
  id: string;
  intents: string[];
  decision: string;
  acceptableDecisions?: string[];
  relation: string;
  requiredTools: { anyOf: string[]; minCalls: number }[];
  forbiddenTools: string[];
  missingFields: string[];
  slots: Record<string, unknown>;
  targetTask?: string;
  targetWorkflow?: string;
  historyMode?: string;
  outcome?: string;
  checks: string[];
  resolvedDate?: string;
  writeDisposition: string;
}
export interface IntentFixture {
  id: string;
  principal: string;
  sessionMode: "saved" | "temporary";
  capabilities: string[];
  tasks: (RoutingTask & { executionState: string; owner?: string })[];
  results: (JsonObject & { ref: string; kind: string })[];
  resources: (JsonObject & { ref: string; kind: string; version: number; owner: string })[];
  actions: JsonObject[];
  selectedResult?: string;
  selectedResource?: string;
  referenceAt?: string;
  history?: { role: string; content: string }[];
}
export async function loadIntentDataset(root = path.resolve("evals/intent-routing")) {
  const read = async (name: string) => JSON.parse(await readFile(path.join(root, name), "utf8"));
  const [cases, expected, fixtures, manifest, definitions] = await Promise.all([
    read("cases.json"),
    read("expected.json"),
    read("fixtures.json"),
    read("manifest.json"),
    read("checks.json"),
  ]);
  for (const [name, data] of [
    ["cases", cases],
    ["expected", expected],
    ["fixtures", fixtures],
  ] as const) {
    if (!Compile(await read(name + ".schema.json")).Check(data))
      throw new Error("INVALID_INTENT_DATASET_SCHEMA");
  }
  const inputs = cases.cases as IntentCase[],
    gold = expected.expected as IntentExpected[],
    states = fixtures.fixtures as Record<string, IntentFixture>;
  const expectedById = new Map(gold.map((e) => [e.id, e]));
  if (
    inputs.length !== 600 ||
    expectedById.size !== inputs.length ||
    new Set(inputs.map((c) => c.id)).size !== inputs.length
  )
    throw new Error("INVALID_INTENT_DATASET_IDS");
  const families = new Map<string, string>();
  for (const c of inputs) {
    if (!expectedById.has(c.id) || !states[c.fixture])
      throw new Error("INVALID_INTENT_DATASET_REFERENCE");
    if (families.has(c.family) && families.get(c.family) !== c.split)
      throw new Error("INTENT_SPLIT_LEAK");
    families.set(c.family, c.split);
  }
  const hash = createHash("sha256")
    .update(JSON.stringify({ cases, expected, fixtures, definitions }))
    .digest("hex");
  return {
    cases: inputs,
    expected: expectedById,
    fixtures: states,
    defaultContext: fixtures.defaultContext as { referenceAt: string; timeZone: string },
    manifest,
    definitions: definitions.checks as { id: string; description: string }[],
    hash,
  };
}
export function intentFixtureContext(
  c: IntentCase,
  f: IntentFixture,
  defaults: { referenceAt: string; timeZone: string },
): RoutingContext {
  const tasks = f.tasks
    .filter((t) => !t.owner || t.owner === f.principal)
    .map((t) => {
      const result = f.results.find((r) => r.ref === t.choiceResult || r.ref === t.formResult);
      const destinations = Array.isArray(result?.destinations)
        ? (result.destinations as { name: string }[])
        : [];
      return {
        ...t,
        needsVerification: t.status === "running" && t.executionState !== "ready",
        candidates: destinations.map((d) => d.name),
      };
    });
  const selected = f.resources.find((r) => r.ref === f.selectedResource && r.owner === f.principal);
  let event: RoutingContext["event"];
  if (c.event) {
    const e = c.event,
      task = tasks.find(
        (t) => t.ref === e.target || t.choiceResult === e.target || t.formResult === e.target,
      ),
      r = f.results.find((r) => r.ref === e.target);
    let valid = Boolean(
      task &&
      task.revision === e.revision &&
      task.status === "waiting_for_input" &&
      r &&
      r.revision === e.revision,
    );
    if (valid && e.type === "form_submit") {
      const fields = (r!.fields ?? []) as {
        key: string;
        type: string;
        required: boolean;
        options?: string[];
      }[];
      valid =
        Object.keys(e.values ?? {}).every((k) => fields.some((f) => f.key === k)) &&
        fields.every(
          (f) =>
            (!f.required || Boolean(e.values?.[f.key]?.trim())) &&
            (f.type !== "select" || !e.values?.[f.key] || f.options?.includes(e.values[f.key])),
        );
    } else if (valid && e.type === "place_select")
      valid =
        (r!.origins as { id: string }[]).some((p) => p.id === e.originId) &&
        (r!.destinations as { id: string }[]).some((p) => p.id === e.destinationId);
    else if (e.type === "action_confirm") valid = false; // Confirmation endpoints are tested separately; never inferred from text.
    event = { type: e.type, valid, taskRef: task?.ref };
  }
  return {
    input: c.input,
    referenceAt: f.referenceAt ?? defaults.referenceAt,
    timeZone: defaults.timeZone,
    sessionMode: f.sessionMode,
    capabilities: f.capabilities,
    tasks,
    results: f.results.map((r) => ({
      ref: r.ref,
      kind: r.kind,
      ...(r.request && typeof r.request === "object" ? { request: r.request as JsonObject } : {}),
    })),
    ...(selected
      ? { selectedResource: { ref: selected.ref, kind: selected.kind, version: selected.version } }
      : {}),
    ...(f.selectedResult ? { selectedResult: f.selectedResult } : {}),
    ...(event ? { event } : {}),
    ...(f.history?.some((h) => h.content.includes("为什么一年有四季"))
      ? { previousTopic: "conversation" as const }
      : {}),
  };
}
const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x) => b.includes(x));
/** These observations are routing only. Candidate exposure is never counted as an executed tool. */
export function observeIntentRoute(
  context: RoutingContext,
  expected: IntentExpected,
  observed?: RoutingDecision,
  routerBudget: 0 | 1 = 0,
) {
  const route = observed ?? routeInput(context),
    checks: InvariantCheck[] = [];
  const check = (id: string, actual: boolean) =>
    checks.push({ id, expected: true, actual, passed: actual });
  check("INTENTS", sameSet(route.intents, expected.intents));
  check("DECISION", (expected.acceptableDecisions ?? [expected.decision]).includes(route.decision));
  check("RELATION", route.relation === expected.relation);
  check("TASK_BINDING", route.task?.ref === expected.targetTask);
  check("WORKFLOW_BINDING", route.workflowId === expected.targetWorkflow);
  check("HISTORY_MODE", route.historyMode === expected.historyMode);
  check("MISSING_FIELDS", sameSet(route.missingFields, expected.missingFields));
  check("ROUTER_MODEL_CALLS", route.routerModelCalls <= routerBudget);
  const supported = new Set(["NO_EXTRA_ROUTER_MODEL"]);
  return {
    route,
    checks,
    inapplicableChecks:
      routerBudget === 1 ? expected.checks.filter((id) => id === "NO_EXTRA_ROUTER_MODEL") : [],
    unsupportedChecks: expected.checks.filter((id) => !supported.has(id)),
    candidateCoverage: expected.requiredTools.length
      ? expected.requiredTools.filter((g) => g.anyOf.some((n) => route.candidateTools.includes(n)))
          .length / expected.requiredTools.length
      : null,
  };
}
export function routingEvalDataset(cases: IntentCase[]): EvalDataset {
  return {
    version: 1,
    cases: cases.map((c) => ({
      id: c.id,
      category: c.category,
      scenario: "intent-routing",
      turns: [c.input],
      params: { fixture: c.fixture, split: c.split },
      modes: ["offline", "live"],
    })),
    expected: new Map(
      cases.map((c) => [
        c.id,
        { id: c.id, required: [], allowedTools: [], before: [], finalPattern: "" },
      ]),
    ),
  };
}
export function routingExecution(route: RoutingDecision, checks: InvariantCheck[]): EvalExecution {
  return {
    turns: [
      {
        status: route.decision,
        finalText: "routing-observation-only",
        toolCalls: 0,
        calls: [],
        activatedTools: [],
        requestedTools: [],
      },
    ],
    messages: [],
    discoveries: [],
    checks,
    usage: {
      agentModelCalls: route.routerModelCalls,
      rerankerModelCalls: 0,
      embeddingCalls: 0,
      inputTokens: null,
      outputTokens: null,
      embeddingInputTokens: null,
      estimatedInputTokens: 0,
      observedTokenCalls: 0,
      discoveryLatencyMs: 0,
      totalLatencyMs: route.elapsedMs,
    },
  };
}
