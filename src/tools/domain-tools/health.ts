import Type from "typebox";
import { defineTool, ToolExecutionError, type RegisteredTool } from "../registry.ts";
import type { HealthRepository } from "../../domains/health/repository.ts";
import { HealthMetricSchema, HEALTH_LABELS, type HealthQuery } from "../../domains/health/types.ts";
import { searchHealthKnowledge } from "../../domains/health/knowledge.ts";
import { AgendaError, type AgendaContext } from "../../domains/agenda/types.ts";
import { resolveDate } from "../../domains/agenda/time.ts";
import type { BusinessResultStore } from "../../domains/results.ts";

export const HEALTH_READ_NAMES = [
  "listHealthRecords",
  "getHealthRecord",
  "showHealthTrend",
  "searchHealthKnowledge",
] as const;
export function createHealthTools(options: {
  repository: () => Promise<HealthRepository>;
  context: () => AgendaContext;
  results: BusinessResultStore;
  published?: (id: string) => void;
}): RegisteredTool[] {
  const str = (n = 128) => Type.String({ minLength: 1, maxLength: n });
  const range = { metric: HealthMetricSchema, from: str(60), to: str(60) };
  const specs = {
    listHealthRecords: {
      schema: Type.Object(
        { ...range, cursor: Type.Optional(str()) },
        { additionalProperties: false },
      ),
      description:
        "查询本人已确认健康记录，包含真实ID和版本；按指标和日期范围分页，from/to保留相对日期。未查询到就是没有记录。",
    },
    getHealthRecord: {
      schema: Type.Object({ id: str() }, { additionalProperties: false }),
      description: "读取本人的单条健康记录及版本，修改或删除前核实；不查询其他人的记录。",
    },
    showHealthTrend: {
      schema: Type.Object(range, { additionalProperties: false }),
      description:
        "在本条消息中展示本人的健康记录与趋势；实际记录按单位、测量情境、来源分别展示，不换算、不诊断。最多500条，过多请缩小日期范围。",
    },
    searchHealthKnowledge: {
      schema: Type.Object({ query: str(200) }, { additionalProperties: false }),
      description:
        "查询已核实的血压/血糖记录和复诊准备科普，返回官方来源、复核日期与适用范围；无匹配时说明缺失，不用于诊断、处方或剂量调整。",
    },
  };
  return Object.entries(specs).map(([name, spec]) =>
    defineTool({
      name,
      description: spec.description,
      parameters: spec.schema,
      async execute(input, { signal }) {
        const a = input as Record<string, string>;
        const c = options.context();
        const active = () => {
          if (signal?.aborted)
            throw new ToolExecutionError("HEALTH_QUERY_CANCELLED", "查询已取消。");
        };
        try {
          active();
          if (name === "searchHealthKnowledge") {
            const data = searchHealthKnowledge(a.query!);
            const r = await options.results.put(data, c.requestId);
            active();
            options.published?.(r.id);
            return { resultId: r.id, ...data };
          }
          const repo = await options.repository();
          if (name === "getHealthRecord") return repo.get(a.id!);
          const query: HealthQuery = {
            metric: a.metric as HealthQuery["metric"],
            from: resolveDate(a.from!, c.referenceAt, c.timeZone),
            to: resolveDate(a.to!, c.referenceAt, c.timeZone),
            ...(a.cursor ? { cursor: a.cursor } : {}),
          };
          if (name === "listHealthRecords") return repo.list(query);
          const trend = await repo.trend(query);
          active();
          const r = await options.results.put(
            {
              kind: "health_trend",
              title: HEALTH_LABELS[query.metric] + "记录与趋势",
              query,
              missing: trend.count ? [] : ["所选范围没有已确认记录"],
            },
            c.requestId,
          );
          active();
          options.published?.(r.id);
          // Raw notes are available via getHealthRecord; the model receives bounded factual points.
          return {
            resultId: r.id,
            ...trend,
            groups: trend.groups.map((g) => ({
              ...g,
              points: g.points.map((p) => ({
                id: p.id,
                version: p.version,
                date: p.data.dateExpression,
                time: p.data.time ?? null,
                values: p.data.values,
              })),
            })),
          };
        } catch (error) {
          if (error instanceof AgendaError)
            throw new ToolExecutionError(
              error.code,
              "健康记录查询未完成，请核对指标、日期范围和存储状态。",
            );
          throw error;
        }
      },
    }),
  );
}
