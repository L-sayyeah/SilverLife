import { describe, it, expect } from "vitest";
import {
  resolveDate,
  resolveTime,
  instant,
  validDate,
  dateRange,
  localDate,
} from "../src/domains/agenda/time.ts";
import { holidayCalendar } from "../src/domains/agenda/holidays.ts";
const now = "2026-10-23T08:00:00.000Z";
describe("B1 trusted dates and public calendar", () => {
  it("anchors next Sunday to the next Monday-based week", () => {
    expect(resolveDate("下周日", now)).toBe("2026-11-01");
    expect(resolveDate("本周日", now)).toBe("2026-10-25");
    expect(resolveDate("下下周一", now)).toBe("2026-11-02");
  });
  it("uses the user's local day at midnight and crosses years", () => {
    expect(localDate("2026-12-31T17:00:00Z", "Asia/Shanghai")).toBe("2027-01-01");
    expect(resolveDate("明天", "2026-12-31T15:59:00Z")).toBe("2027-01-01");
    expect(resolveDate("明天", now, "America/Los_Angeles")).toBe("2026-10-24");
  });
  it("rejects invalid dates and ambiguous unqualified weekdays", () => {
    expect(() => validDate("2026-02-29")).toThrow("INVALID_DATE");
    expect(() => resolveDate("下个月31号", "2026-01-05T00:00:00Z")).toThrow("INVALID_DATE");
    expect(() => resolveDate("周日", now)).toThrow("DATE_NEEDS_CLARIFICATION");
    expect(() => dateRange("2026-01-01", "2028-01-01")).toThrow("INVALID_DATE_RANGE");
  });
  it("parses explicit clock times without choosing a missing hour", () => {
    expect(resolveTime("上午九点")).toBe("09:00");
    expect(resolveTime("下午三点半")).toBe("15:30");
    expect(resolveTime(" 下午三点半 ")).toBe("15:30");
    expect(() => resolveTime("十十点")).toThrow("INVALID_TIME");
    expect(resolveTime("09:05")).toBe("09:05");
    expect(resolveTime("晚上19点10分")).toBe("19:10");
    expect(() => resolveTime("上午")).toThrow("TIME_NEEDS_CLARIFICATION");
    expect(() => resolveTime("25:00")).toThrow("INVALID_TIME");
  });
  it("converts to UTC and rejects DST gaps and folds", () => {
    expect(instant("2026-11-01", "09:00", "Asia/Shanghai")).toBe("2026-11-01T01:00:00.000Z");
    expect(() => instant("2026-03-08", "02:30", "America/New_York")).toThrow("TIME_DOES_NOT_EXIST");
    expect(() => instant("2026-11-01", "01:30", "America/New_York")).toThrow("TIME_AMBIGUOUS");
  });
  it("distinguishes official holidays, adjusted workdays and unknown coverage", () => {
    const r = holidayCalendar("2026-01-01", "2026-01-04");
    expect(r.days.find((d) => d.date === "2026-01-04")?.type).toBe("workday");
    expect(r.days.filter((d) => d.type === "holiday")).toHaveLength(3);
    const coverage = r.coverage[0]!;
    expect("source" in coverage ? coverage.source : undefined).toContain("beijing.gov.cn");
    expect(holidayCalendar("2027-01-01", "2027-01-31").coverage[0]?.verified).toBe(false);
  });
});
