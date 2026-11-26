import { AgendaError, type AgendaContext, type AgendaResource } from "../agenda/types.ts";
import { instant, localDate, resolveDate, resolveTime, validTimeZone } from "../agenda/time.ts";
import {
  HEALTH_METRICS,
  HEALTH_LABELS,
  type HealthData,
  type HealthMetric,
  HealthInputProperties,
} from "./types.ts";

export const HEALTH_FIELDS = Object.keys(HealthInputProperties);
const aliases: Record<string, string> = {
  mmHg: "mmHg",
  毫米汞柱: "mmHg",
  "mmol/L": "mmol/L",
  "mmol/l": "mmol/L",
  毫摩尔每升: "mmol/L",
  "mg/dL": "mg/dL",
  "mg/dl": "mg/dL",
  毫克每分升: "mg/dL",
  kg: "kg",
  千克: "kg",
  公斤: "kg",
  斤: "斤",
  h: "h",
  小时: "h",
  min: "min",
  分钟: "min",
  步: "步",
};
const units: Record<HealthMetric, string[]> = {
  blood_pressure: ["mmHg"],
  blood_glucose: ["mmol/L", "mg/dL"],
  weight: ["kg", "斤"],
  sleep: ["h", "min"],
  activity: ["步", "min"],
};
// Match full aliases longest first: “公斤” must not also authorize the different unit “斤”.
const mentionedUnits = new RegExp(
  `(?<![A-Za-z])(?:${Object.keys(aliases)
    .sort((a, b) => b.length - a.length)
    .join("|")})(?![A-Za-z])`,
  "gu",
);
const string = (v: unknown, max: number) => {
  if (typeof v !== "string" || v.length > max || v.includes("\0"))
    throw new AgendaError("INVALID_HEALTH_INPUT");
  return v.trim();
};
export function normalizeHealth(
  name: string,
  input: Record<string, unknown>,
  context: AgendaContext,
  before?: AgendaResource,
  evidence = true,
): { args: Record<string, unknown>; preview: HealthData } {
  const create = name.startsWith("create"),
    del = name.startsWith("delete");
  const allowed = del
    ? ["id", "expectedVersion"]
    : [...HEALTH_FIELDS, ...(create ? [] : ["id", "expectedVersion"])];
  if (Object.keys(input).some((k) => !allowed.includes(k)))
    throw new AgendaError("INVALID_HEALTH_INPUT");
  if (!create && (!before || before.version !== input.expectedVersion))
    throw new AgendaError("AGENDA_VERSION_CONFLICT", 409);
  if (del)
    return {
      args: { id: input.id, expectedVersion: input.expectedVersion },
      preview: before!.data as HealthData,
    };
  const raw: Record<string, unknown> = { ...(before?.data ?? {}), ...input };
  const metric = raw.metric as HealthMetric;
  if (before && "metric" in before.data && before.data.metric !== metric)
    throw new AgendaError("INVALID_HEALTH_METRIC");
  if (!HEALTH_METRICS.includes(metric)) throw new AgendaError("INVALID_HEALTH_METRIC");
  const unit = aliases[string(raw.unit, 30)];
  if (!unit || !units[metric].includes(unit)) throw new AgendaError("HEALTH_UNIT_REQUIRED");
  if (
    evidence &&
    input.unit !== undefined &&
    ![...context.input.matchAll(mentionedUnits)].some((match) => aliases[match[0]] === unit)
  )
    throw new AgendaError("HEALTH_UNIT_REQUIRED");
  const reading = string(raw.reading, 60).replace(/\s/gu, "").replace(/／/gu, "/");
  if (
    !(
      metric === "blood_pressure"
        ? /^\d+(?:\.\d{1,2})?\/\d+(?:\.\d{1,2})?$/u
        : /^\d+(?:\.\d{1,3})?$/u
    ).test(reading)
  )
    throw new AgendaError("INVALID_HEALTH_READING");
  const values = reading.split("/").map(Number);
  if (
    values.some((v) => !Number.isFinite(v) || v < 0 || v > 1_000_000) ||
    (metric !== "activity" && metric !== "sleep" && values.some((v) => v === 0)) ||
    (metric === "blood_pressure" && values[0]! <= values[1]!) ||
    (metric === "sleep" && values[0]! > (unit === "h" ? 24 : 1440)) ||
    (metric === "activity" && unit === "步" && !Number.isInteger(values[0]))
  )
    throw new AgendaError("INVALID_HEALTH_READING");
  if (
    evidence &&
    input.reading !== undefined &&
    values.some(
      (v) =>
        !new RegExp(`(?<![\\d.])${String(v).replace(".", "\\.")}(?:\\.0+)?(?![\\d.])`, "u").test(
          context.input,
        ),
    )
  )
    throw new AgendaError("HEALTH_VALUE_EVIDENCE_REQUIRED");
  const zone = validTimeZone(typeof raw.timeZone === "string" ? raw.timeZone : context.timeZone),
    dateRaw = string(raw.dateExpression, 60);
  if (
    evidence &&
    input.timeZone !== undefined &&
    zone !== context.timeZone &&
    !context.input.includes(zone)
  )
    throw new AgendaError("HEALTH_TIMEZONE_EVIDENCE_REQUIRED");
  if (!dateRaw) throw new AgendaError("HEALTH_TIME_REQUIRED");
  if (evidence && input.dateExpression !== undefined && !context.input.includes(dateRaw))
    throw new AgendaError("DATE_EVIDENCE_REQUIRED");
  const now = dateRaw === "刚刚" || dateRaw === "现在";
  const date = now
    ? localDate(context.referenceAt, zone)
    : resolveDate(dateRaw, context.referenceAt, zone);
  const time = now
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date(context.referenceAt))
    : raw.time
      ? resolveTime(string(raw.time, 40).replace(/钟$/u, ""))
      : undefined;
  const measuredAt = time ? instant(date, time, zone) : undefined;
  if (evidence && input.time && !context.input.includes(String(input.time)))
    throw new AgendaError("HEALTH_TIME_EVIDENCE_REQUIRED");
  if (
    date > localDate(context.referenceAt, zone) ||
    (measuredAt && measuredAt > context.referenceAt)
  )
    throw new AgendaError("HEALTH_TIME_IN_FUTURE");
  const measurementContext = (raw.measurementContext ??
    "unspecified") as HealthData["measurementContext"];
  const contextEvidence: Record<string, string[]> = {
    unspecified: [],
    fasting: ["空腹"],
    post_meal_2h: ["餐后2小时", "餐后两小时", "饭后2小时", "饭后两小时"],
    random: ["随机"],
    resting: ["静息", "休息"],
    after_activity: ["运动后", "活动后"],
  };
  if (
    !(measurementContext in contextEvidence) ||
    (metric !== "blood_glucose" &&
      ["fasting", "post_meal_2h", "random"].includes(measurementContext)) ||
    (metric !== "blood_pressure" && ["resting", "after_activity"].includes(measurementContext))
  )
    throw new AgendaError("INVALID_HEALTH_CONTEXT");
  if (
    evidence &&
    input.measurementContext !== undefined &&
    measurementContext !== "unspecified" &&
    !contextEvidence[measurementContext]!.some((w) => context.input.includes(w))
  )
    throw new AgendaError("HEALTH_CONTEXT_REQUIRED");
  const source = (raw.source ?? "user_report") as HealthData["source"];
  if (!["user_report", "device_report", "medical_report"].includes(source))
    throw new AgendaError("INVALID_HEALTH_SOURCE");
  if (
    evidence &&
    input.source !== undefined &&
    source !== "user_report" &&
    !(source === "device_report" ? /设备|血压计|血糖仪|手表|体重秤/u : /报告|化验|体检/u).test(
      context.input,
    )
  )
    throw new AgendaError("INVALID_HEALTH_SOURCE");
  const preview: HealthData = {
    kind: "health",
    title: HEALTH_LABELS[metric],
    metric,
    reading: values.join("/"),
    values,
    unit,
    dateExpression: date,
    ...(time ? { time } : {}),
    timeZone: zone,
    precision: time ? "time" : "date",
    ...(measuredAt ? { measuredAt } : {}),
    measurementContext,
    source,
    note: raw.note === undefined ? "" : string(raw.note, 1000),
  };
  const args: Record<string, unknown> = Object.fromEntries(
    HEALTH_FIELDS.filter((k) => k in preview).map((k) => [k, preview[k as keyof HealthData]]),
  );
  if (!create) Object.assign(args, { id: input.id, expectedVersion: input.expectedVersion });
  return { args, preview };
}
