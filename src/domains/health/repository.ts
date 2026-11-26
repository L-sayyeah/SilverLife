import type { PgMemoryDatabase } from "../../memory/persistence/database.ts";
import { assertIdentity } from "../../memory/persistence/types.ts";
import { AgendaError } from "../agenda/types.ts";
import { dateRange } from "../agenda/time.ts";
import {
  HEALTH_METRICS,
  type HealthQuery,
  type HealthListQuery,
  type HealthRecord,
  type HealthData,
} from "./types.ts";
interface Row {
  id: string;
  version: number;
  data: HealthData;
  created_at: Date;
  updated_at: Date;
}
const map = (r: Row): HealthRecord => ({
  id: r.id,
  version: r.version,
  data: r.data,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});
export class HealthRepository {
  constructor(
    private readonly db: PgMemoryDatabase,
    private readonly owner: string,
  ) {
    assertIdentity(owner, "USER_ID");
  }
  async get(id: string): Promise<HealthRecord> {
    assertIdentity(id, "HEALTH_ID");
    const r = await this.db.query<Row>("SELECT * FROM health_records WHERE user_id=$1 AND id=$2", [
      this.owner,
      id,
    ]);
    if (!r.rows[0]) throw new AgendaError("HEALTH_NOT_FOUND", 404);
    return map(r.rows[0]);
  }
  async list(q: HealthListQuery) {
    dateRange(q.from, q.to);
    if (q.metric !== undefined && !HEALTH_METRICS.includes(q.metric))
      throw new AgendaError("INVALID_HEALTH_METRIC");
    if (q.cursor) assertIdentity(q.cursor, "HEALTH_CURSOR");
    const r = await this.db.query<Row>(
      `SELECT * FROM health_records WHERE user_id=$1 AND ($2::text IS NULL OR data->>'metric'=$2)
       AND data->>'dateExpression'>=$3 AND data->>'dateExpression'<=$4
       AND ($5::text IS NULL OR (data->>'dateExpression',COALESCE(data->>'time',''),id)<
         (SELECT data->>'dateExpression',COALESCE(data->>'time',''),id FROM health_records WHERE user_id=$1 AND id=$5))
       ORDER BY data->>'dateExpression' DESC,COALESCE(data->>'time','') DESC,id DESC LIMIT 51`,
      [this.owner, q.metric ?? null, q.from, q.to, q.cursor ?? null],
    );
    return {
      items: r.rows.slice(0, 50).map(map),
      nextCursor: r.rows.length > 50 ? r.rows[49]!.id : null,
    };
  }
  async trend(q: HealthQuery) {
    dateRange(q.from, q.to);
    if (!HEALTH_METRICS.includes(q.metric)) throw new AgendaError("INVALID_HEALTH_METRIC");
    const r = await this.db.query<Row>(
      "SELECT * FROM health_records WHERE user_id=$1 AND data->>'metric'=$2 AND data->>'dateExpression'>=$3 AND data->>'dateExpression'<=$4 ORDER BY data->>'dateExpression',COALESCE(data->>'time',''),id LIMIT 501",
      [this.owner, q.metric, q.from, q.to],
    );
    if (r.rows.length > 500) throw new AgendaError("HEALTH_TREND_TOO_LARGE");
    const groups = new Map<
      string,
      {
        unit: string;
        measurementContext: string;
        source: string;
        timeZone: string;
        points: HealthRecord[];
      }
    >();
    for (const row of r.rows) {
      const d = row.data,
        key = JSON.stringify([d.unit, d.measurementContext, d.source, d.timeZone]);
      let g = groups.get(key);
      if (!g) {
        g = {
          unit: d.unit,
          measurementContext: d.measurementContext,
          source: d.source,
          timeZone: d.timeZone,
          points: [],
        };
        groups.set(key, g);
      }
      g.points.push(map(row));
    }
    return {
      query: q,
      count: r.rows.length,
      groups: [...groups.values()],
      notice: "仅展示本人已确认记录；不同单位、测量情境和来源分组，不自动换算或判断临床风险。",
    };
  }
}
