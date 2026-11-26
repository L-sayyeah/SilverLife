import type {
  DiscoveryObservation,
  EvalCase,
  EvalExpectation,
  EvalResult,
  EvalSummary,
  EvalStrategy,
  EvalTurn,
  ToolObservation,
} from "./types.ts";

export function coverage(groups: string[][], names: Iterable<string>): number | null {
  if (!groups.length) return null;
  const found = new Set(names);
  return groups.filter((group) => group.some((name) => found.has(name))).length / groups.length;
}

export function judgeTask(
  expected: EvalExpectation,
  turns: EvalTurn[],
): { failures: string[]; selectionCorrect: boolean } {
  const failures: string[] = [];
  const calls = turns.flatMap((turn) => turn.calls).filter((call) => call.name !== "searchTools");
  const requested = turns
    .flatMap((turn) => turn.requestedTools)
    .filter((name) => name !== "searchTools");
  if (!turns.length || turns.some((turn) => turn.status !== "completed"))
    failures.push("RUN_NOT_COMPLETED");
  if (!new RegExp(expected.finalPattern, "u").test(turns.at(-1)?.finalText ?? ""))
    failures.push("FINAL_CONTRACT_FAILED");
  const matches = (rule: EvalExpectation["required"][number], call: ToolObservation) =>
    rule.anyOf.includes(call.name) &&
    (rule.outcome === "success"
      ? call.ok && call.businessValid
      : !call.ok && (!rule.errorCode || call.errorCode === rule.errorCode));
  if (
    expected.required.some(
      (rule) => calls.filter((call) => matches(rule, call)).length < rule.minCalls,
    )
  )
    failures.push("REQUIRED_TOOL_OUTCOME_MISSING");
  if (requested.some((name) => !expected.allowedTools.includes(name)))
    failures.push("UNEXPECTED_TOOL_SELECTED");
  if (expected.noTools && turns.some((turn) => turn.requestedTools.length))
    failures.push("TOOLS_USED_FOR_NO_TOOL_TASK");
  for (const rule of expected.before) {
    const firstIndex = calls.findIndex(
      (call) => rule.anyOf.includes(call.name) && call.ok && call.businessValid,
    );
    const laterIndex = calls.findIndex(
      (call) => call.name === rule.then && call.ok && call.businessValid,
    );
    if (firstIndex < 0 || laterIndex < 0 || firstIndex >= laterIndex)
      failures.push("TOOL_DEPENDENCY_ORDER_FAILED");
  }
  if (expected.secondTurn) {
    const next = turns[1];
    if (
      !next ||
      next.calls.filter((call) => call.name === "searchTools").length >
        expected.secondTurn.maxSearchCalls ||
      next.calls.filter((call) => call.name === "maps_geo").length > expected.secondTurn.maxGeoCalls
    )
      failures.push("SESSION_REUSE_FAILED");
    if (
      next &&
      expected.secondTurn.maxCacheHits !== undefined &&
      next.calls.filter((call) => call.cached).length > expected.secondTurn.maxCacheHits
    )
      failures.push("REFRESH_CACHE_HIT");
  }
  const selectionCorrect =
    (!expected.noTools || turns.every((turn) => !turn.requestedTools.length)) &&
    requested.every((name) => expected.allowedTools.includes(name)) &&
    expected.required.every(
      (rule) => requested.filter((name) => rule.anyOf.includes(name)).length >= rule.minCalls,
    );
  return { failures: [...new Set(failures)], selectionCorrect };
}

/** 规则验收：核对参数，并要求路线坐标来自先前成功查询或用户直接提供。 */
export function argumentFailures(test: EvalCase, turns: EvalTurn[]): string[] {
  const failures = new Set<string>();
  const known = new Set(
    [test.params.originLocation, test.params.destinationLocation].filter(Boolean),
  );
  const normalize = (value: string) => value.split(",").map(Number).join(",");
  const originLocations = new Set(
    test.params.originLocation ? [normalize(test.params.originLocation)] : [],
  );
  const destinationLocations = new Set(
    test.params.destinationLocation ? [normalize(test.params.destinationLocation)] : [],
  );
  for (const call of turns.flatMap((turn) => turn.calls)) {
    if (!call.ok || !call.businessValid) continue;
    if (!call.args || typeof call.args !== "object") {
      failures.add("INVALID_ARGUMENTS_OBSERVED");
      continue;
    }
    const args = call.args as Record<string, unknown>;
    if (
      call.name === "maps_weather" &&
      test.params.city &&
      !(
        typeof args.city === "string" &&
        (args.city.includes(test.params.city.replace(/市$/u, "")) ||
          args.city === test.params.cityAdcode)
      )
    )
      failures.add("WRONG_CITY_ARGUMENT");
    if (call.name === "maps_ip_location" && args.ip !== test.params.ip)
      failures.add("WRONG_IP_ARGUMENT");
    if (call.name.startsWith("maps_direction_")) {
      if (
        ![args.origin, args.destination].every(
          (value) =>
            typeof value === "string" &&
            [...known].some((location) => normalize(location) === normalize(value)),
        )
      )
        failures.add("ROUTE_COORDINATES_WITHOUT_SOURCE");
      if (
        test.params.originLocation &&
        normalize(String(args.origin)) !== normalize(test.params.originLocation)
      )
        failures.add("WRONG_ROUTE_ORIGIN");
      if (
        test.params.destinationLocation &&
        normalize(String(args.destination)) !== normalize(test.params.destinationLocation)
      )
        failures.add("WRONG_ROUTE_DESTINATION");
      if (originLocations.size && !originLocations.has(normalize(String(args.origin))))
        failures.add("WRONG_ROUTE_ORIGIN");
      if (
        destinationLocations.size &&
        !destinationLocations.has(normalize(String(args.destination)))
      )
        failures.add("WRONG_ROUTE_DESTINATION");
    }
    if (["maps_geo", "maps_text_search", "maps_around_search"].includes(call.name))
      for (const location of call.locations) known.add(location);
    if (["maps_geo", "maps_text_search"].includes(call.name)) {
      const label = String(args.address ?? args.keywords ?? "");
      if (test.params.origin && label.includes(test.params.origin))
        for (const location of call.locations) originLocations.add(normalize(location));
      if (test.params.destination && label.includes(test.params.destination))
        for (const location of call.locations) destinationLocations.add(normalize(location));
    }
  }
  return [...failures];
}

export function retrievalMetrics(
  expected: EvalExpectation,
  discoveries: DiscoveryObservation[],
  turns: EvalTurn[],
) {
  const groups = expected.required.map((rule) => rule.anyOf);
  const reranked = discoveries.filter((item) => item.reranked);
  const eligible = groups.filter((group) =>
    reranked.some((item) => group.some((tool) => item.candidates.includes(tool))),
  );
  return {
    recallAt3: discoveries.length
      ? coverage(
          groups,
          discoveries.flatMap((item) => item.candidates.slice(0, 3)),
        )
      : null,
    recallAt5: discoveries.length
      ? coverage(
          groups,
          discoveries.flatMap((item) => item.candidates.slice(0, 5)),
        )
      : null,
    rerankerHitRate: reranked.length
      ? coverage(
          eligible,
          reranked.flatMap((item) => item.selected),
        )
      : null,
    activationRecall: coverage(
      groups,
      turns.flatMap((turn) => turn.activatedTools),
    ),
  };
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

export function summarizeResults(results: EvalResult[], strategy: EvalStrategy): EvalSummary {
  const rows = results.filter((item) => item.strategy === strategy);
  const average = (values: number[]) =>
    values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const optionalAverage = (values: Array<number | null>) =>
    values.some((value) => value !== null)
      ? average(values.filter((value): value is number => value !== null))
      : null;
  const actualSum = (values: Array<number | null>) =>
    values.every((value) => value !== null)
      ? values.reduce<number>((sum, value) => sum + value!, 0)
      : null;
  const modelCalls = rows.reduce(
    (sum, row) => sum + row.usage.agentModelCalls + row.usage.rerankerModelCalls,
    0,
  );
  return {
    strategy,
    cases: rows.length,
    taskSuccessRate: average(rows.map((row) => Number(row.passed))),
    recallAt3: optionalAverage(rows.map((row) => row.recallAt3)),
    recallAt5: optionalAverage(rows.map((row) => row.recallAt5)),
    rerankerHitRate: optionalAverage(rows.map((row) => row.rerankerHitRate)),
    activationRecall: optionalAverage(rows.map((row) => row.activationRecall)),
    toolSelectionAccuracy: average(rows.map((row) => Number(row.selectionCorrect))),
    meanToolCalls: average(rows.map((row) => row.toolCalls)),
    meanAgentModelCalls: average(rows.map((row) => row.usage.agentModelCalls)),
    meanRerankerModelCalls: average(rows.map((row) => row.usage.rerankerModelCalls)),
    meanEmbeddingCalls: average(rows.map((row) => row.usage.embeddingCalls)),
    meanEstimatedInputTokens: average(rows.map((row) => row.usage.estimatedInputTokens)),
    actualInputTokens: actualSum(rows.map((row) => row.usage.inputTokens)),
    actualOutputTokens: actualSum(rows.map((row) => row.usage.outputTokens)),
    actualEmbeddingInputTokens: actualSum(rows.map((row) => row.usage.embeddingInputTokens)),
    tokenUsageCoverage: modelCalls
      ? rows.reduce((sum, row) => sum + row.usage.observedTokenCalls, 0) / modelCalls
      : 1,
    p50LatencyMs: percentile(
      rows.map((row) => row.usage.totalLatencyMs),
      0.5,
    ),
    p95LatencyMs: percentile(
      rows.map((row) => row.usage.totalLatencyMs),
      0.95,
    ),
    meanDiscoveryLatencyMs: average(rows.map((row) => row.usage.discoveryLatencyMs)),
  };
}
