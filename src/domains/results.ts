import { randomUUID } from "node:crypto";
import type { PgMemoryDatabase } from "../memory/persistence/database.ts";
import type { RecipeResult, MenuResult, NutritionResult } from "./meals/types.ts";
import type { PlaceResult, RouteResult, PlaceChoicesResult } from "./travel/types.ts";
import type { TaskFormResult } from "./task-form.ts";
import type { HealthTrendResult, HealthKnowledgeResult } from "./health/types.ts";
import type { HistorySources } from "./history.ts";
export type BusinessData =
  | RecipeResult
  | MenuResult
  | NutritionResult
  | PlaceResult
  | RouteResult
  | PlaceChoicesResult
  | HealthTrendResult
  | HealthKnowledgeResult
  | HistorySources
  | TaskFormResult;
export interface BusinessResult {
  id: string;
  sessionId: string;
  requestId: string;
  taskId: string | null;
  kind: BusinessData["kind"];
  data: BusinessData;
  createdAt: string;
  turnId?: string;
  messageId?: string;
}
export interface BusinessResultReference {
  ref: string;
  kind: BusinessData["kind"];
  title: string;
  createdAt: string;
}
export function resultSummary(data: BusinessData): unknown {
  if (data.kind === "place_choices")
    return {
      ...data,
      origins: data.origins.map(({ id, name, address, city }) => ({
        id,
        name,
        address,
        ...(city ? { city } : {}),
      })),
      destinations: data.destinations.map(({ id, name, address, city }) => ({
        id,
        name,
        address,
        ...(city ? { city } : {}),
      })),
    };
  if (data.kind === "recipes")
    return {
      ...data,
      recipes: data.recipes.map(({ steps, ingredients, ...r }) => ({
        ...r,
        ingredientNames: ingredients.map((x) => x.name),
        stepCount: steps.length,
      })),
    };
  if (data.kind === "menu")
    return {
      ...data,
      days: data.days.map((d) => ({
        ...d,
        meals: d.meals.map((m) => ({
          ...m,
          recipes: m.recipes.map((r) => ({
            id: r.id,
            name: r.name,
            source: r.source,
            missing: r.missing,
          })),
        })),
      })),
    };
  if (data.kind === "route")
    return {
      ...data,
      alternatives: data.alternatives.map(
        ({ instructions, geometry: _geometry, legs: _legs, ...r }) => {
          void _geometry;
          void _legs;
          return { ...r, instructionCount: instructions.length };
        },
      ),
    };
  return data;
}
/** Map coordinates stay in host/UI storage, including when the model reads full directions. */
export function modelBusinessDetail(data: BusinessData): BusinessData {
  if (data.kind !== "route") return data;
  return {
    ...data,
    alternatives: data.alternatives.map(({ geometry: _geometry, ...r }) => {
      void _geometry;
      return r;
    }),
  };
}
/** Per-session result cache. Saved chats persist projections, never the unbounded MCP body. */
export class BusinessResultStore {
  private readonly local = new Map<string, BusinessResult>();
  constructor(
    private readonly sessionId: string,
    private readonly pg?: { db: PgMemoryDatabase; owner: string },
  ) {}
  async put(data: BusinessData, requestId: string, taskId?: string): Promise<BusinessResult> {
    if (Buffer.byteLength(JSON.stringify(data)) > 512_000)
      throw new Error("BUSINESS_RESULT_TOO_LARGE");
    const r: BusinessResult = {
      id: randomUUID(),
      sessionId: this.sessionId,
      requestId,
      taskId: taskId ?? null,
      kind: data.kind,
      data: structuredClone(data),
      createdAt: new Date().toISOString(),
    };
    if (this.pg) {
      const count = await this.pg.db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM business_results WHERE user_id=$1 AND session_id=$2",
        [this.pg.owner, this.sessionId],
      );
      if (Number(count.rows[0]?.count) >= 500) throw new Error("BUSINESS_RESULT_LIMIT");
      const saved = await this.pg.db.query(
        `INSERT INTO business_results(id,user_id,session_id,request_id,task_id,kind,data,created_at) SELECT $1,$2,$3,$4,$5,$6,$7,$8 FROM sessions WHERE user_id=$2 AND id=$3 AND status='active'`,
        [
          r.id,
          this.pg.owner,
          this.sessionId,
          requestId,
          r.taskId,
          r.kind,
          JSON.stringify(data),
          r.createdAt,
        ],
      );
      if (saved.rowCount !== 1) throw new Error("BUSINESS_SESSION_UNAVAILABLE");
    } else {
      if (this.local.size >= 500) throw new Error("BUSINESS_RESULT_LIMIT");
      this.local.set(r.id, r);
    }
    return r;
  }
  async list(id?: string): Promise<BusinessResult[]> {
    if (!this.pg)
      return [...this.local.values()]
        .filter((x) => id === undefined || x.id === id)
        .map((x) => structuredClone(x));
    const r = await this.pg.db.query<{
      id: string;
      request_id: string;
      task_id: string | null;
      kind: BusinessData["kind"];
      data: BusinessData;
      created_at: Date;
      turn_id?: string;
      message_id?: string;
    }>(
      `SELECT b.*,t.id AS turn_id,m.id AS message_id FROM business_results b
      LEFT JOIN conversation_turns t ON t.session_id=b.session_id AND t.request_id=b.request_id
      LEFT JOIN conversation_messages m ON m.turn_id=t.id AND m.role='assistant'
      WHERE b.user_id=$1 AND b.session_id=$2 AND ($3::text IS NULL OR b.id=$3) ORDER BY b.created_at,b.id LIMIT 500`,
      [this.pg.owner, this.sessionId, id ?? null],
    );
    return r.rows.map((x) => ({
      id: x.id,
      sessionId: this.sessionId,
      requestId: x.request_id,
      taskId: x.task_id,
      kind: x.kind,
      data: x.data,
      createdAt: x.created_at.toISOString(),
      ...(x.turn_id ? { turnId: x.turn_id } : {}),
      ...(x.message_id ? { messageId: x.message_id } : {}),
    }));
  }
  async get(id: string): Promise<BusinessResult> {
    const r = (await this.list(id))[0];
    if (!r) throw new Error("BUSINESS_RESULT_NOT_FOUND");
    return r;
  }
  async latest(kinds: BusinessData["kind"][]): Promise<BusinessResult | undefined> {
    if (!this.pg) {
      const r = [...this.local.values()].reverse().find((x) => kinds.includes(x.kind));
      return r ? structuredClone(r) : undefined;
    }
    const r = await this.pg.db.query<{ id: string }>(
      "SELECT id FROM business_results WHERE user_id=$1 AND session_id=$2 AND kind=ANY($3::text[]) ORDER BY created_at DESC,id DESC LIMIT 1",
      [this.pg.owner, this.sessionId, kinds],
    );
    return r.rows[0] ? this.get(r.rows[0].id) : undefined;
  }

  /** Completion is checked in storage, independently of the recent-chat window. */
  async latestCompleted(
    kinds: BusinessData["kind"][],
    completedRequestIds?: ReadonlySet<string>,
  ): Promise<BusinessResult | undefined> {
    if (!this.pg) {
      const r = [...this.local.values()]
        .reverse()
        .find((x) => kinds.includes(x.kind) && completedRequestIds?.has(x.requestId));
      return r ? structuredClone(r) : undefined;
    }
    const r = await this.pg.db.query<{ id: string }>(
      `SELECT b.id FROM business_results b JOIN conversation_turns t
       ON t.session_id=b.session_id AND t.request_id=b.request_id
       WHERE b.user_id=$1 AND b.session_id=$2 AND t.status='completed'
       AND b.kind=ANY($3::text[]) ORDER BY b.created_at DESC,b.id DESC LIMIT 1`,
      [this.pg.owner, this.sessionId, kinds],
    );
    return r.rows[0] ? this.get(r.rows[0].id) : undefined;
  }

  /** A small catalog of committed results; no recipe bodies, geometry or MCP text is loaded. */
  async recentReferences(
    completedRequestIds?: ReadonlySet<string>,
  ): Promise<BusinessResultReference[]> {
    if (!this.pg)
      return [...this.local.values()]
        .reverse()
        .filter((r) => completedRequestIds?.has(r.requestId))
        .slice(0, 4)
        .map((r) => ({
          ref: r.id,
          kind: r.kind,
          title: r.data.title.slice(0, 120),
          createdAt: r.createdAt,
        }));
    const rows = await this.pg.db.query<{
      ref: string;
      kind: BusinessData["kind"];
      title: string;
      created_at: Date;
    }>(
      `SELECT b.id AS ref,b.kind,left(b.data->>'title',120) AS title,b.created_at
       FROM business_results b JOIN conversation_turns t ON t.session_id=b.session_id AND t.request_id=b.request_id
       WHERE b.user_id=$1 AND b.session_id=$2 AND t.status='completed'
       ORDER BY b.created_at DESC,b.id DESC LIMIT 4`,
      [this.pg.owner, this.sessionId],
    );
    return rows.rows.map((r) => ({
      ref: r.ref,
      kind: r.kind,
      title: r.title,
      createdAt: r.created_at.toISOString(),
    }));
  }
}
