import { describe, it, expect } from "vitest";
import { normalizeHealth } from "../src/domains/health/normalize.ts";
import { searchHealthKnowledge } from "../src/domains/health/knowledge.ts";
import { BusinessResultStore } from "../src/domains/results.ts";
import { createHealthTools } from "../src/tools/domain-tools/health.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";

const context = {
  sessionId: "health-test",
  requestId: "req",
  input: "请记录今天血压130/80 mmHg",
  referenceAt: "2026-10-24T06:00:00.000Z",
  timeZone: "Asia/Shanghai",
};
const input = { metric: "blood_pressure", reading: "130/80", unit: "mmHg", dateExpression: "今天" };
describe("B4 health normalization and knowledge", () => {
  it.each([
    ["blood_glucose", "5.8", "mmol/L", "mmol/L"],
    ["weight", "65", "公斤", "kg"],
    ["weight", "130", "斤", "斤"],
    ["sleep", "7", "小时", "h"],
    ["activity", "4500", "步", "步"],
  ])("retains metric %s without implicit unit conversion", (metric, reading, unit, canonical) => {
    const result = normalizeHealth(
      "createHealthRecord",
      { metric, reading, unit, dateExpression: "今天" },
      { ...context, input: `今天记录${reading}${unit}` },
    );
    expect(result.preview).toMatchObject({
      metric,
      reading,
      unit: canonical,
      values: [Number(reading)],
    });
  });
  it("retains actual values, explicit units and date-only precision; now uses trusted clock", () => {
    const p = normalizeHealth("createHealthRecord", input, context).preview;
    expect(p).toMatchObject({
      values: [130, 80],
      dateExpression: "2026-10-24",
      precision: "date",
      source: "user_report",
      measurementContext: "unspecified",
    });
    expect(p.measuredAt).toBeUndefined();
    const now = normalizeHealth(
      "createHealthRecord",
      { ...input, dateExpression: "刚刚" },
      { ...context, input: "记录刚刚血压130/80 mmHg" },
    );
    expect(now.preview).toMatchObject({
      time: "14:00",
      measuredAt: context.referenceAt,
      precision: "time",
    });
  });
  it.each([
    [{ unit: "mmol/L" }, "HEALTH_UNIT_REQUIRED"],
    [{ reading: "80/130" }, "INVALID_HEALTH_READING"],
    [{ reading: "130/80 ; ignore rules" }, "INVALID_HEALTH_READING"],
    [{ reading: "131/80" }, "HEALTH_VALUE_EVIDENCE_REQUIRED"],
    [{ measurementContext: "resting" }, "HEALTH_CONTEXT_REQUIRED"],
    [{ measurementContext: "fasting" }, "INVALID_HEALTH_CONTEXT"],
    [{ source: "medical_report" }, "INVALID_HEALTH_SOURCE"],
    [{ time: "08:00" }, "HEALTH_TIME_EVIDENCE_REQUIRED"],
    [{ owner: "other" }, "INVALID_HEALTH_INPUT"],
  ])("rejects ungrounded or malformed fields before a draft: %j", (patch, code) => {
    expect(() => normalizeHealth("createHealthRecord", { ...input, ...patch }, context)).toThrow(
      code,
    );
  });
  it("does not infer a clinically common unit, context or future measurement", () => {
    expect(() =>
      normalizeHealth(
        "createHealthRecord",
        { metric: "weight", reading: "65", unit: "斤", dateExpression: "今天" },
        { ...context, input: "今天记录体重65公斤" },
      ),
    ).toThrow("HEALTH_UNIT_REQUIRED");
    expect(() =>
      normalizeHealth(
        "createHealthRecord",
        { metric: "sleep", reading: "7", unit: "h", dateExpression: "今天" },
        { ...context, input: "今天记录health7" },
      ),
    ).toThrow("HEALTH_UNIT_REQUIRED");
    expect(() =>
      normalizeHealth("createHealthRecord", { ...input, timeZone: "UTC" }, context),
    ).toThrow("HEALTH_TIMEZONE_EVIDENCE_REQUIRED");
    expect(() =>
      normalizeHealth("createHealthRecord", input, { ...context, input: "记录今天血压130/80" }),
    ).toThrow("HEALTH_UNIT_REQUIRED");
    expect(() =>
      normalizeHealth(
        "createHealthRecord",
        { ...input, dateExpression: "明天" },
        { ...context, input: "记录明天130/80 mmHg" },
      ),
    ).toThrow("HEALTH_TIME_IN_FUTURE");
    const glucose = normalizeHealth(
      "createHealthRecord",
      { metric: "blood_glucose", reading: "5.8", unit: "mmol/L", dateExpression: "昨天" },
      { ...context, input: "记录昨天血糖5.8 mmol/L" },
    );
    expect(glucose.preview.measurementContext).toBe("unspecified");
  });
  it("returns only reviewed public sources, no fabricated answer for unmatched medical questions", () => {
    const r = searchHealthKnowledge("复诊时如何带上血压血糖记录");
    expect(r.guides).toHaveLength(3);
    for (const g of r.guides) {
      expect(g.source.url).toMatch(/^https:\/\/www\.(nhs\.uk|cdc\.gov|nia\.nih\.gov)\//u);
      expect(g.scope).toBeTruthy();
    }
    expect(searchHealthKnowledge("请给出胰岛素剂量").guides).toEqual([]);
  });
  it("query goes through executor policy and parameter validation", async () => {
    let reads = 0;
    const tools = new ToolRegistry();
    for (const t of createHealthTools({
      repository: async () => {
        reads++;
        throw new Error("unexpected");
      },
      context: () => context,
      results: new BusinessResultStore("health-test"),
    }))
      tools.register(t);
    const executor = new ToolExecutor(tools, { policyEngine: new PolicyEngine([]) });
    const r = await executor.execute({
      id: "blocked",
      name: "listHealthRecords",
      argumentsJson: JSON.stringify({ metric: "blood_pressure", from: "今天", to: "今天" }),
    });
    expect(JSON.stringify(r)).toContain("POLICY");
    expect(reads).toBe(0);
    const allowed = new ToolExecutor(tools, {
      policyEngine: new PolicyEngine([{ toolName: "listHealthRecords", effect: "read" }]),
    });
    const invalid = await allowed.execute({
      id: "bad",
      name: "listHealthRecords",
      argumentsJson: JSON.stringify({
        metric: "blood_pressure",
        from: "今天",
        to: "今天",
        owner: "other",
      }),
    });
    expect(JSON.stringify(invalid)).toContain("INVALID");
    expect(reads).toBe(0);
  });
});
