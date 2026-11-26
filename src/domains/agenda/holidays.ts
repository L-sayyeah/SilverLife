import { readFileSync } from "node:fs";
import { addDays, dateRange, validDate } from "./time.ts";

interface HolidayData {
  region: string;
  year: number;
  version: string;
  publishedAt: string;
  source: string;
  document: string;
  holidays: { name: string; from: string; to: string }[];
  workdays: string[];
}
const data = JSON.parse(
  readFileSync(new URL("../../../data/holidays/CN-2026.json", import.meta.url), "utf8"),
) as HolidayData;
if (
  data.region !== "CN" ||
  data.year !== 2026 ||
  !data.source.startsWith("https://www.beijing.gov.cn/") ||
  data.holidays.length > 20 ||
  data.workdays.length > 30
)
  throw new Error("INVALID_HOLIDAY_DATA");
const days = new Map<string, { date: string; name: string; type: "holiday" | "workday" }>();
for (const h of data.holidays) {
  dateRange(h.from, h.to);
  for (let d = h.from; d <= h.to; d = addDays(d, 1))
    days.set(d, { date: d, name: h.name, type: "holiday" });
}
for (const d of data.workdays)
  days.set(validDate(d), { date: d, name: "调休上班", type: "workday" });
export function holidayCalendar(from: string, to: string) {
  dateRange(from, to);
  const years = Array.from(
    { length: +to.slice(0, 4) - +from.slice(0, 4) + 1 },
    (_, i) => +from.slice(0, 4) + i,
  );
  return {
    region: "CN",
    coverage: years.map((year) => ({
      year,
      verified: year === data.year,
      ...(year === data.year
        ? {
            source: data.source,
            version: data.version,
            publishedAt: data.publishedAt,
            document: data.document,
          }
        : { message: "该年度放假调休安排尚未核实" }),
    })),
    days: [...days.values()]
      .filter((d) => d.date >= from && d.date <= to)
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}
