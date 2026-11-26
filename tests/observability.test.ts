import { describe, expect, it } from "vitest";
import {
  OBSERVABILITY_CASES,
  executeObservability,
  judgeObservability,
  runObservability,
} from "../src/eval/observability.ts";
import { reportMarkdown } from "../src/eval/reporter.ts";

describe("H5.5 deterministic system observability", () => {
  it.each(OBSERVABILITY_CASES)("%s %s: %s", async (_id, fault) => {
    const execution = await executeObservability(fault);
    expect(execution.failure).toBeUndefined();
    expect(execution.checks!.length).toBeGreaterThanOrEqual(2);
    expect(judgeObservability(execution).failures).toEqual([]);
  });
  it("rejects missing or contradictory evidence and renders a dedicated gate", async () => {
    const execution = await executeObservability("privacy");
    expect(judgeObservability({ ...execution, checks: [] }).failures).toEqual([
      "MISSING_INVARIANT_EVIDENCE",
    ]);
    execution.checks!.push({ id: "SECRET_LEAK", actual: true, expected: false, passed: true });
    expect(judgeObservability(execution).failures).toContain("SECRET_LEAK");
    const report = await runObservability({ caseIds: ["OB01", "OB04", "OB05"] });
    expect(report.results.every((r) => r.passed)).toBe(true);
    expect(reportMarkdown(report)).toContain("H5.5 System Observability");
    expect(reportMarkdown(report)).toContain("Gate: PASS");
  });
});
