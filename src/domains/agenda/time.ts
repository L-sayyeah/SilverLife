import { AgendaError } from "./types.ts";

export function validTimeZone(zone: string): string {
  if (typeof zone !== "string" || zone.length > 80) throw new AgendaError("INVALID_TIME_ZONE");
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone }).format();
  } catch {
    throw new AgendaError("INVALID_TIME_ZONE");
  }
  return zone;
}
function parts(at: Date, zone: string) {
  const values = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
    wall: Date.UTC(
      +values.year!,
      +values.month! - 1,
      +values.day!,
      +values.hour!,
      +values.minute!,
      +values.second!,
    ),
  };
}
export function localDate(referenceAt: string, zone = "Asia/Shanghai"): string {
  validTimeZone(zone);
  const at = new Date(referenceAt);
  if (!Number.isFinite(at.getTime())) throw new AgendaError("INVALID_REFERENCE_TIME");
  return parts(at, zone).date;
}
export function validDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1970-01-01" || value > "2100-12-31")
    throw new AgendaError("INVALID_DATE");
  const d = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value)
    throw new AgendaError("INVALID_DATE");
  return value;
}
export function addDays(date: string, days: number): string {
  const d = new Date(`${validDate(date)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return validDate(d.toISOString().slice(0, 10));
}
export function resolveDate(
  expression: string,
  referenceAt: string,
  zone = "Asia/Shanghai",
): string {
  if (typeof expression !== "string" || expression.length > 60)
    throw new AgendaError("INVALID_DATE");
  const s = expression.trim();
  const today = localDate(referenceAt, zone);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return validDate(s);
  const relative: Record<string, number> = {
    今天: 0,
    明天: 1,
    后天: 2,
    大后天: 3,
    昨天: -1,
    前天: -2,
  };
  if (Object.hasOwn(relative, s)) return addDays(today, relative[s]!);
  const week = /^(本|这|下|下下)周([一二三四五六日天])$/.exec(s);
  if (week) {
    const day = new Date(today + "T00:00:00Z").getUTCDay() || 7;
    const target = "一二三四五六日".indexOf(week[2]!.replace("天", "日")) + 1;
    return addDays(today, target - day + (week[1] === "下" ? 7 : week[1] === "下下" ? 14 : 0));
  }
  const nextMonth = /^下个月(\d{1,2})[日号]$/.exec(s);
  if (nextMonth) {
    const d = new Date(today + "T00:00:00Z");
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + 1);
    return validDate(`${d.toISOString().slice(0, 7)}-${nextMonth[1]!.padStart(2, "0")}`);
  }
  const absolute = /^(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]?$/.exec(s);
  if (absolute)
    return validDate(
      `${absolute[1] ?? today.slice(0, 4)}-${absolute[2]!.padStart(2, "0")}-${absolute[3]!.padStart(2, "0")}`,
    );
  throw new AgendaError("DATE_NEEDS_CLARIFICATION");
}
function number(s: string): number {
  if (/^\d+$/.test(s)) return +s;
  const digits = "零一二三四五六七八九";
  s = s.replaceAll("两", "二");
  if (!/^(?:[零一二三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)$/.test(s))
    return NaN;
  if (s.includes("十")) {
    const [a, b] = s.split("十");
    return (a ? digits.indexOf(a) : 1) * 10 + (b ? digits.indexOf(b) : 0);
  }
  return s.length === 1 ? digits.indexOf(s) : NaN;
}
export function resolveTime(value: string): string {
  if (typeof value !== "string" || value.length > 40) throw new AgendaError("INVALID_TIME");
  value = value.trim();
  const m =
    /^(凌晨|早上|上午|中午|下午|晚上)?\s*([0-9零一二三四五六七八九十两]+)(?::|点|时)(?:([0-9零一二三四五六七八九十两]+)分?|半)?$/.exec(
      value.trim(),
    );
  if (!m) throw new AgendaError("TIME_NEEDS_CLARIFICATION");
  let hour = number(m[2]!);
  const minute = value.endsWith("半") ? 30 : m[3] ? number(m[3]) : 0;
  if (["下午", "晚上"].includes(m[1] ?? "") && hour < 12) hour += 12;
  if (m[1] === "中午" && hour < 11) hour += 12;
  if (m[1] === "凌晨" && hour === 12) hour = 0;
  if (
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59
  )
    throw new AgendaError("INVALID_TIME");
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
export function instant(date: string, time: string, zone: string): string {
  validDate(date);
  validTimeZone(zone);
  time = resolveTime(time);
  const wall = Date.parse(`${date}T${time}:00Z`);
  const offsets = new Set(
    [-36, -24, -12, 0, 12, 24, 36].map((h) => {
      const n = wall + h * 3600_000;
      return parts(new Date(n), zone).wall - n;
    }),
  );
  const candidates = [...offsets]
    .map((offset) => wall - offset)
    .filter((n) => {
      const p = parts(new Date(n), zone);
      return p.date === date && p.time === time;
    });
  if (candidates.length !== 1)
    throw new AgendaError(candidates.length ? "TIME_AMBIGUOUS" : "TIME_DOES_NOT_EXIST");
  return new Date(candidates[0]!).toISOString();
}
export function dateRange(from: string, to: string): void {
  validDate(from);
  validDate(to);
  if (to < from || Date.parse(to) - Date.parse(from) > 366 * 86400_000)
    throw new AgendaError("INVALID_DATE_RANGE");
}
