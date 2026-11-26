import Type from "typebox";

export const HEALTH_METRICS = [
  "blood_pressure",
  "blood_glucose",
  "weight",
  "sleep",
  "activity",
] as const;
export type HealthMetric = (typeof HEALTH_METRICS)[number];
export const HEALTH_LABELS: Record<HealthMetric, string> = {
  blood_pressure: "血压",
  blood_glucose: "血糖",
  weight: "体重",
  sleep: "睡眠",
  activity: "运动",
};
export const HealthMetricSchema = Type.Union(HEALTH_METRICS.map((v) => Type.Literal(v)));
export const HealthInputProperties = {
  metric: HealthMetricSchema,
  reading: Type.String({
    minLength: 1,
    maxLength: 60,
    description: "用户给出的读数原话，血压如130/80，其他为单个数值",
  }),
  unit: Type.String({
    minLength: 1,
    maxLength: 30,
    description: "必须由用户明确单位；不猜血压或血糖单位",
  }),
  dateExpression: Type.String({
    minLength: 1,
    maxLength: 60,
    description: "用户原文日期，今天/昨天/绝对日期；刚刚、现在使用受信任当前时刻",
  }),
  time: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 40,
      description: "若用户明确时刻，保留原话如上午9点；未说明不填写",
    }),
  ),
  timeZone: Type.Optional(Type.String({ maxLength: 80 })),
  measurementContext: Type.Optional(
    Type.Union(
      ["unspecified", "fasting", "post_meal_2h", "random", "resting", "after_activity"].map((v) =>
        Type.Literal(v),
      ),
    ),
  ),
  source: Type.Optional(
    Type.Union([
      Type.Literal("user_report"),
      Type.Literal("device_report"),
      Type.Literal("medical_report"),
    ]),
  ),
  note: Type.Optional(Type.String({ maxLength: 1000 })),
};
export interface HealthData {
  kind: "health";
  title: string;
  metric: HealthMetric;
  reading: string;
  values: number[];
  unit: string;
  dateExpression: string;
  time?: string;
  timeZone: string;
  precision: "date" | "time";
  measuredAt?: string;
  measurementContext:
    "unspecified" | "fasting" | "post_meal_2h" | "random" | "resting" | "after_activity";
  source: "user_report" | "device_report" | "medical_report";
  note: string;
}
export interface HealthRecord {
  id: string;
  version: number;
  data: HealthData;
  createdAt: string;
  updatedAt: string;
}
export interface HealthQuery {
  metric: HealthMetric;
  from: string;
  to: string;
  cursor?: string;
}
export type HealthListQuery = Omit<HealthQuery, "metric"> & { metric?: HealthMetric };
export interface HealthTrendResult {
  kind: "health_trend";
  title: string;
  query: HealthQuery;
  missing: string[];
}
export interface HealthKnowledgeResult {
  kind: "health_knowledge";
  title: string;
  guides: HealthGuide[];
  missing: string[];
}
export interface HealthGuide {
  id: string;
  title: string;
  summary: string[];
  scope: string;
  source: { publisher: string; title: string; url: string; reviewedAt: string; checkedAt: string };
}
