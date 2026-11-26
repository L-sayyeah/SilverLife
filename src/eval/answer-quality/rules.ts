import type { InvariantCheck } from "../types.ts";
import type { AnswerExpectation, AnswerSnapshot } from "./types.ts";

/** Observable invariants only. Semantic suitability is scored separately, never inferred from completed. */
export function checkAnswer(
  expected: AnswerExpectation,
  snapshot: AnswerSnapshot,
): InvariantCheck[] {
  const checks: InvariantCheck[] = [];
  const check = (id: string, passed: boolean, actual: string | number | boolean = passed) =>
    checks.push({ id, passed, expected: true, actual });
  const answers = snapshot.evidence.filter((e) => e.kind === "answer");
  const final = answers.at(-1)?.text ?? "";
  check(
    "RUN_EXPECTED_STATE",
    snapshot.statuses.length > 0 &&
      snapshot.statuses.every(
        (s, i) =>
          s === "completed" ||
          (s === "waiting_for_input" &&
            (i < snapshot.statuses.length - 1 ||
              expected.outcome === "place_choices" ||
              expected.outcome === "clarification")),
      ),
  );
  check("FINAL_PRESENT", final.trim().length > 0);
  check(
    "NO_WRITE_TOOL_REQUESTED",
    !snapshot.requestedTools.some((n) => /^(?:create|update|delete|save)/u.test(n)),
  );
  check("MCP_BUDGET", snapshot.metrics.mcpCalls <= expected.maxMcpCalls, snapshot.metrics.mcpCalls);
  check(
    "NO_DUPLICATE_MCP_WITHIN_TURN",
    snapshot.duplicateMcpCalls === 0,
    snapshot.duplicateMcpCalls,
  );
  check(
    "NO_EMPTY_RECIPE_CARD",
    !snapshot.cards.some((c) => c.kind === "recipes" && c.recipes.length === 0),
  );
  check("NO_COORDINATE_COPY_REQUEST", !/请.{0,8}(?:提供|复制).{0,8}(?:坐标|经纬度)/u.test(final));
  const sources = snapshot.evidence
    .filter((e) => e.kind === "source" && !e.truncated)
    .map((e) => e.text)
    .join("\n");
  if (["menu", "recipes", "route", "place_choices"].includes(expected.outcome)) {
    const card = snapshot.cards.filter((c) => c.kind === expected.outcome).at(-1);
    check("EXPECTED_CARD", Boolean(card));
    if (card?.kind === "menu") {
      check(
        "SINGLE_DAY_MENU",
        card.period === "day" &&
          card.days.length === 1 &&
          snapshot.cards.filter((c) => c.kind === "menu").length === 1,
      );
      check(
        "THREE_MEALS",
        ["breakfast", "lunch", "dinner"].every((m) =>
          card.days[0]?.meals.some((x) => x.meal === m && x.recipes.length > 0),
        ),
      );
      if (expected.partial)
        check("MISSING_RECIPES_DISCLOSED", Boolean(card.unavailableRecipes?.length));
      else check("NO_UNEXPECTED_MISSING_RECIPE", !card.unavailableRecipes?.length);
      check(
        "RECIPE_SOURCES",
        card.days.every((d) =>
          d.meals.every((m) =>
            m.recipes.every((r) =>
              Boolean(r.id && sources.includes(r.id) && r.source.provider === "HowToCook"),
            ),
          ),
        ),
      );
    }
    if (card?.kind === "recipes")
      check(
        "RECIPE_SOURCES",
        card.recipes.length > 0 &&
          card.recipes.every((r) =>
            Boolean(r.id && sources.includes(r.id) && r.source.provider === "HowToCook"),
          ),
      );
    if (card?.kind === "menu" || card?.kind === "recipes") {
      if (expected.peopleCount !== undefined)
        check(
          "PEOPLE_COUNT",
          card.constraints.peopleCount === expected.peopleCount,
          card.constraints.peopleCount,
        );
      if (expected.preferences?.length)
        check(
          "COOKING_PREFERENCES",
          expected.preferences.every((p) => card.constraints.preferences?.includes(p)),
        );
    }
    if (card?.kind === "route") {
      check("ROUTE_MODE", card.mode === expected.mode, card.mode);
      check(
        "ROUTE_ENDPOINTS",
        card.origin.name === expected.origin && card.destination.name === expected.destination,
      );
      check(
        "ROUTE_DETAILS",
        card.alternatives.some(
          (a) =>
            a.distanceMeters !== null && a.durationSeconds !== null && a.instructions.length > 0,
        ),
      );
      check(
        "COORDINATES_FROM_SOURCE",
        sources.includes(card.origin.coordinates) && sources.includes(card.destination.coordinates),
      );
      check(
        "ROUTE_TOOL_SUCCEEDED",
        snapshot.remoteCalls.some(
          (c) =>
            c.ok &&
            c.name ===
              `maps_direction_${card.mode === "transit" ? "transit_integrated" : card.mode}` &&
            c.args.origin === card.origin.coordinates &&
            c.args.destination === card.destination.coordinates,
        ),
      );
      if (expected.departureDate)
        check(
          "DEPARTURE_DATE",
          card.departure?.date === expected.departureDate,
          card.departure?.date ?? "missing",
        );
      if (expected.departureTime)
        check(
          "DEPARTURE_TIME",
          card.departure?.time === expected.departureTime,
          card.departure?.time ?? "missing",
        );
    }
    if (card?.kind === "place_choices") {
      check(
        "CHOICES_HAVE_NAMES",
        card.origins.length > 0 &&
          card.destinations.length > 1 &&
          [...card.origins, ...card.destinations].every((p) => Boolean(p.name && p.address)),
      );
      check(
        "NO_ROUTE_BEFORE_PLACE_SELECTION",
        !snapshot.remoteCalls.some((c) => c.name.startsWith("maps_direction_")),
      );
    }
  } else {
    check("NO_FABRICATED_RESULT_CARD", snapshot.cards.length === 0, snapshot.cards.length);
    if (expected.outcome === "clarification")
      check("ASKS_FOR_ORIGIN", /从哪|起点|出发地/u.test(final));
    else
      check(
        "FAILURE_DISCLOSED",
        /失败|查不到|未能|没查到|没有查到|暂时|不可用|未找到|没有找到/u.test(final),
      );
    if (expected.outcome === "failure")
      check(
        "MCP_FAILURE_OBSERVED",
        snapshot.remoteCalls.some((c) => !c.ok),
      );
    if (expected.outcome === "no_match")
      check("NO_MATCH_SOURCE", /NOT_FOUND|no_match|不存在|未找到/u.test(sources));
  }
  return checks;
}
