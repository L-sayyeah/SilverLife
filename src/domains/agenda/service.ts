import { createHash, randomUUID } from "node:crypto";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import type { PgMemoryDatabase } from "../../memory/persistence/database.ts";
import { assertIdentity } from "../../memory/persistence/types.ts";
import { jsonClone } from "../../memory/json.ts";
import {
  AgendaError,
  AGENDA_WRITES,
  type AgendaAction,
  type AgendaActionName,
  type AgendaContext,
  type AgendaData,
  type AgendaResource,
  type EventData,
} from "./types.ts";
import { dateRange, instant, localDate, resolveDate, resolveTime, validTimeZone } from "./time.ts";
import { eventDates, occurrence, syncReminders } from "../reminders/schedule.ts";
import { normalizeHealth, HEALTH_FIELDS } from "../health/normalize.ts";
import { normalizePreference, preferenceResource, type PreferenceData } from "../preferences.ts";
import { PgUserProfileStore } from "../../memory/profile/store.ts";
import { ProfileConflictError } from "../../memory/profile/types.ts";

interface ResourceRow {
  id: string;
  version: number;
  data: AgendaData;
  created_at: Date;
  updated_at: Date;
}
interface AgendaSql {
  query<R extends QueryResultRow = QueryResultRow>(
    sql: string,
    params: unknown[],
  ): Promise<QueryResult<R>>;
}
interface ActionRow {
  id: string;
  session_id: string | null;
  request_id: string;
  tool_name: AgendaActionName;
  version: number;
  status: AgendaAction["status"];
  args: Record<string, unknown>;
  args_hash: string;
  preview: AgendaData;
  before_data: AgendaData | null;
  result: AgendaAction["result"] | null;
  expires_at: Date;
  created_at: Date;
  reference_at: Date;
  time_zone: string;
}
const fields = {
  event: [
    "title",
    "dateExpression",
    "time",
    "endDateExpression",
    "endTime",
    "timeZone",
    "location",
    "description",
    "reminderMinutesBefore",
    "repeatFrequency",
    "repeatUntil",
  ],
  note: ["title", "content", "kind", "dateExpression"],
};
export function canonicalHash(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, v) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
          : v,
      ),
    )
    .digest("hex");
}
function text(v: unknown, max: number, required = true): string {
  if (typeof v !== "string" || v.length > max || v.includes("\0") || (required && !v.trim()))
    throw new AgendaError("INVALID_AGENDA_INPUT");
  return v.trim();
}
function revision(v: unknown): number {
  if (!Number.isSafeInteger(v) || Number(v) < 1 || Number(v) >= 2147483647)
    throw new AgendaError("INVALID_VERSION");
  return Number(v);
}
function resource(r: ResourceRow): AgendaResource {
  return {
    id: r.id,
    version: r.version,
    data: r.data,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
function action(r: ActionRow): AgendaAction {
  return {
    id: r.id,
    sessionId: r.session_id,
    requestId: r.request_id,
    toolName: r.tool_name,
    version: r.version,
    status: r.status,
    args: r.args,
    preview: r.preview,
    ...(r.before_data ? { before: r.before_data } : {}),
    ...(r.result ? { result: r.result } : {}),
    expiresAt: r.expires_at.toISOString(),
    createdAt: r.created_at.toISOString(),
  };
}
function tableFor(name: string): "notes" | "agenda_events" | "health_records" {
  return name.endsWith("HealthRecord")
    ? "health_records"
    : name.endsWith("Note")
      ? "notes"
      : "agenda_events";
}

export class AgendaService {
  readonly owner: string;
  constructor(
    readonly db: PgMemoryDatabase,
    owner: string,
    readonly clock: () => Date = () => new Date(),
  ) {
    assertIdentity(owner, "USER_ID");
    this.owner = owner;
  }
  private async lockOwner(tx: PoolClient) {
    const r = await tx.query("SELECT 1 FROM users WHERE id=$1 FOR UPDATE", [this.owner]);
    if (!r.rows.length) throw new AgendaError("ACCOUNT_NOT_FOUND", 404);
  }
  private async rawResource(
    tx: AgendaSql,
    table: "notes" | "agenda_events" | "health_records",
    id: unknown,
  ): Promise<ResourceRow> {
    const safe = text(id, 128);
    const r = await tx.query<ResourceRow>(`SELECT * FROM ${table} WHERE user_id=$1 AND id=$2`, [
      this.owner,
      safe,
    ]);
    if (!r.rows[0]) throw new AgendaError("AGENDA_NOT_FOUND", 404);
    return r.rows[0];
  }
  async getResource(
    kind: "event" | "note" | "health" | "preference",
    id: string,
    occurrenceDate?: string,
  ) {
    if (kind === "preference") return preferenceResource(this.db, this.owner, id);
    const r = resource(
      await this.rawResource(
        this.db,
        kind === "health" ? "health_records" : kind === "event" ? "agenda_events" : "notes",
        id,
      ),
    );
    return kind === "event" && occurrenceDate
      ? { ...r, data: occurrence(r.data as EventData, occurrenceDate), occurrenceDate }
      : r;
  }
  private normalize(
    name: AgendaActionName,
    input: Record<string, unknown>,
    context: AgendaContext,
    before?: AgendaResource,
    evidence = true,
  ): { args: Record<string, unknown>; preview: AgendaData } {
    if (name.endsWith("Preference"))
      return normalizePreference(name, input, context, before, evidence);
    if (name.endsWith("HealthRecord"))
      return normalizeHealth(name, input, context, before, evidence);
    const isNote = tableFor(name) === "notes";
    const isCreate = name.startsWith("create");
    const isDelete = name.startsWith("delete");
    const actionFields = ["id", "expectedVersion", ...(!isNote ? ["scope", "occurrenceDate"] : [])];
    const allowed = isDelete
      ? actionFields
      : [...fields[isNote ? "note" : "event"], ...(isCreate ? [] : actionFields)];
    if (Object.keys(input).some((k) => !allowed.includes(k)))
      throw new AgendaError("INVALID_AGENDA_INPUT");
    if (
      Object.entries(input).some(
        ([key, value]) =>
          !["expectedVersion", "reminderMinutesBefore"].includes(key) && typeof value !== "string",
      )
    )
      throw new AgendaError("INVALID_AGENDA_INPUT");
    if (!isCreate) {
      text(input.id, 128);
      revision(input.expectedVersion);
      if (!before || before.version !== input.expectedVersion)
        throw new AgendaError("AGENDA_VERSION_CONFLICT", 409);
    }
    const scope = input.scope;
    if (scope !== undefined && !["series", "occurrence"].includes(scope as string))
      throw new AgendaError("INVALID_ACTION_SCOPE");
    if (!isNote && !isCreate && (before!.data as EventData).repeatFrequency && !scope)
      throw new AgendaError("REPEAT_SCOPE_REQUIRED");
    if (scope === "occurrence") {
      if (!before || !(before.data as EventData).repeatFrequency)
        throw new AgendaError("INVALID_ACTION_SCOPE");
      const selected = occurrence(before.data as EventData, text(input.occurrenceDate, 10));
      delete selected.repeatFrequency;
      delete selected.repeatUntil;
      delete selected.excludedDates;
      before = { ...before, data: selected };
    } else if (input.occurrenceDate !== undefined) throw new AgendaError("INVALID_ACTION_SCOPE");
    const scoped = scope
      ? { scope, ...(scope === "occurrence" ? { occurrenceDate: input.occurrenceDate } : {}) }
      : {};
    if (isDelete)
      return {
        args: { id: input.id, expectedVersion: input.expectedVersion, ...scoped },
        preview: before!.data,
      };
    const raw: Record<string, unknown> = { ...(before?.data ?? {}), ...input };
    const zone = validTimeZone(typeof raw.timeZone === "string" ? raw.timeZone : context.timeZone);
    for (const field of ["dateExpression", "endDateExpression", "repeatUntil"]) {
      if (
        evidence &&
        typeof input[field] === "string" &&
        !context.input.includes(input[field] as string)
      )
        throw new AgendaError("DATE_EVIDENCE_REQUIRED");
    }
    const title = text(raw.title, 200);
    let preview: AgendaData;
    if (isNote) {
      const kind = raw.kind ?? "memo";
      if (kind !== "memo" && kind !== "diary") throw new AgendaError("INVALID_AGENDA_INPUT");
      preview = {
        title,
        kind,
        content: text(raw.content, 8000),
        ...(raw.dateExpression
          ? { dateExpression: resolveDate(text(raw.dateExpression, 60), context.referenceAt, zone) }
          : kind === "diary"
            ? { dateExpression: localDate(context.referenceAt, zone) }
            : {}),
      };
    } else {
      const date = resolveDate(text(raw.dateExpression, 60), context.referenceAt, zone);
      const time = raw.time ? resolveTime(text(raw.time, 40)) : undefined;
      const endDate = raw.endDateExpression
        ? resolveDate(text(raw.endDateExpression, 60), context.referenceAt, zone)
        : undefined;
      const endTime = raw.endTime ? resolveTime(text(raw.endTime, 40)) : undefined;
      if (endTime && !time) throw new AgendaError("INVALID_EVENT_END");
      const startAt = time ? instant(date, time, zone) : undefined;
      const endAt = endTime ? instant(endDate ?? date, endTime, zone) : undefined;
      if (
        (endAt && endAt <= startAt!) ||
        (!time && endDate && endDate <= date) ||
        (time && endDate && !endTime)
      )
        throw new AgendaError("INVALID_EVENT_END");
      if (
        (date < localDate(context.referenceAt, zone) &&
          !(scope === "series" && raw.repeatFrequency)) ||
        (isCreate && startAt && startAt <= context.referenceAt)
      )
        throw new AgendaError("EVENT_TIME_IN_PAST");
      preview = {
        title,
        dateExpression: date,
        ...(time ? { time } : {}),
        ...(endDate ? { endDateExpression: endDate } : {}),
        ...(endTime ? { endTime } : {}),
        timeZone: zone,
        location: raw.location ? text(raw.location, 500) : "",
        description: raw.description ? text(raw.description, 4000) : "",
        precision: time ? "time" : "date",
        ...(startAt ? { startAt } : {}),
        ...(endAt ? { endAt } : {}),
      };
      if (raw.repeatFrequency && raw.repeatFrequency !== "none") {
        if (
          scope === "occurrence" ||
          !["daily", "weekly"].includes(raw.repeatFrequency as string) ||
          endDate
        )
          throw new AgendaError("INVALID_REPEAT_RULE");
        preview.repeatFrequency = raw.repeatFrequency as "daily" | "weekly";
        preview.repeatUntil = resolveDate(text(raw.repeatUntil, 60), context.referenceAt, zone);
        preview.excludedDates = (before?.data as EventData | undefined)?.excludedDates ?? [];
        for (const date of eventDates(preview)) {
          if (time) instant(date, time, zone);
          if (endTime) instant(date, endTime, zone);
        }
      }
      if (raw.reminderMinutesBefore !== undefined && raw.reminderMinutesBefore !== null) {
        if (
          !Number.isInteger(raw.reminderMinutesBefore) ||
          Number(raw.reminderMinutesBefore) < 0 ||
          Number(raw.reminderMinutesBefore) > 10080
        )
          throw new AgendaError("INVALID_REMINDER_OFFSET");
        if (!time) throw new AgendaError("REMINDER_TIME_REQUIRED");
        preview.reminderMinutesBefore = Number(raw.reminderMinutesBefore);
        const due = Date.parse(startAt!) - preview.reminderMinutesBefore * 60_000;
        if (due <= Date.parse(context.referenceAt) && (isCreate || !preview.repeatFrequency))
          throw new AgendaError("REMINDER_TIME_IN_PAST");
      }
    }
    const args = Object.fromEntries(
      Object.entries(preview).filter(
        ([k]) => !["precision", "startAt", "endAt", "excludedDates"].includes(k),
      ),
    );
    if (!isCreate) {
      args.id = input.id;
      args.expectedVersion = input.expectedVersion;
    }
    if (!isNote) {
      args.reminderMinutesBefore = (preview as EventData).reminderMinutesBefore ?? null;
      args.repeatFrequency = (preview as EventData).repeatFrequency ?? "none";
      Object.assign(args, scoped);
    }
    return { args, preview };
  }
  async createDraft(name: string, input: unknown, context: AgendaContext): Promise<AgendaAction> {
    if (!AGENDA_WRITES.includes(name as AgendaActionName))
      throw new AgendaError("INVALID_ACTION_TOOL");
    const value = jsonClone(input) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new AgendaError("INVALID_AGENDA_INPUT");
    assertIdentity(context.sessionId, "SESSION_ID");
    assertIdentity(context.requestId, "REQUEST_ID");
    if (context.actionAttemptId !== undefined)
      assertIdentity(context.actionAttemptId, "ACTION_ATTEMPT_ID");
    localDate(context.referenceAt, context.timeZone);
    return this.db.transaction(async (tx) => {
      await this.lockOwner(tx);
      const session = await tx.query("SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2", [
        context.sessionId,
        this.owner,
      ]);
      if (!session.rows.length) throw new AgendaError("AGENDA_REQUIRES_SAVED_SESSION");
      const before = name.startsWith("create")
        ? undefined
        : name.endsWith("Preference")
          ? await preferenceResource(tx, this.owner, value.id)
          : resource(await this.rawResource(tx, tableFor(name), value.id));
      const normalized = this.normalize(name as AgendaActionName, value, context, before);
      const hash = canonicalHash(normalized.args);
      const key =
        name + ":" + hash + (context.actionAttemptId ? ":" + context.actionAttemptId : "");
      const old = await tx.query<ActionRow>(
        "SELECT * FROM action_requests WHERE user_id=$1 AND session_id=$2 AND request_id=$3 AND action_key=$4",
        [this.owner, context.sessionId, context.requestId, key],
      );
      if (old.rows[0]) return action(old.rows[0]);
      const count = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM action_requests WHERE user_id=$1 AND status='pending' AND expires_at>$2",
        [this.owner, this.clock()],
      );
      if (count.rows[0]!.n >= 100) throw new AgendaError("ACTION_LIMIT_REACHED", 429);
      const r = await tx.query<ActionRow>(
        `INSERT INTO action_requests(id,user_id,session_id,request_id,action_key,tool_name,args,args_hash,preview,before_data,status,reference_at,time_zone,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11,$12,$13) RETURNING *`,
        [
          randomUUID(),
          this.owner,
          context.sessionId,
          context.requestId,
          key,
          name,
          JSON.stringify(normalized.args),
          hash,
          JSON.stringify(normalized.preview),
          before ? JSON.stringify(before.data) : null,
          context.referenceAt,
          context.timeZone,
          new Date(this.clock().getTime() + 600_000),
        ],
      );
      return action(r.rows[0]!);
    });
  }
  async getAction(id: string): Promise<AgendaAction> {
    text(id, 128);
    await this.db.query(
      "UPDATE action_requests SET status='expired',updated_at=now() WHERE user_id=$1 AND id=$2 AND status='pending' AND expires_at<=$3",
      [this.owner, id, this.clock()],
    );
    const r = await this.db.query<ActionRow>(
      "SELECT * FROM action_requests WHERE user_id=$1 AND id=$2",
      [this.owner, id],
    );
    if (!r.rows[0]) throw new AgendaError("ACTION_NOT_FOUND", 404);
    return action(r.rows[0]);
  }
  async listActions(sessionId: string) {
    assertIdentity(sessionId, "SESSION_ID");
    await this.db.query(
      "UPDATE action_requests SET status='expired',updated_at=now() WHERE user_id=$1 AND session_id=$2 AND status='pending' AND expires_at<=$3",
      [this.owner, sessionId, this.clock()],
    );
    const r = await this.db.query<
      ActionRow & { turn_id: string | null; message_id: string | null }
    >(
      `SELECT a.*,t.id AS turn_id,m.id AS message_id FROM action_requests a
       LEFT JOIN conversation_turns t ON t.session_id=a.session_id AND t.request_id=a.request_id
       LEFT JOIN conversation_messages m ON m.turn_id=t.id AND m.session_id=a.session_id AND m.role='assistant'
       WHERE a.user_id=$1 AND a.session_id=$2
       ORDER BY (a.status='pending') DESC,a.created_at DESC,a.id DESC LIMIT 100`,
      [this.owner, sessionId],
    );
    return r.rows.map((r) => ({ ...action(r), turnId: r.turn_id, messageId: r.message_id }));
  }
  async changeAction(
    id: string,
    version: number,
    patch?: Record<string, unknown>,
  ): Promise<AgendaAction> {
    text(id, 128);
    revision(version);
    return this.db.transaction(async (tx) => {
      await this.lockOwner(tx);
      const r = await tx.query<ActionRow>(
        "SELECT * FROM action_requests WHERE user_id=$1 AND id=$2 FOR UPDATE",
        [this.owner, id],
      );
      const old = r.rows[0];
      if (!old) throw new AgendaError("ACTION_NOT_FOUND", 404);
      if (old.version !== version) throw new AgendaError("ACTION_VERSION_CONFLICT", 409);
      if (old.status !== "pending") {
        if (patch === undefined && old.status === "cancelled") return action(old);
        throw new AgendaError("ACTION_NOT_PENDING", 409);
      }
      if (old.expires_at <= this.clock()) throw new AgendaError("ACTION_EXPIRED", 409);
      if (patch === undefined) {
        const changed = await tx.query<ActionRow>(
          "UPDATE action_requests SET status='cancelled',updated_at=now() WHERE id=$1 RETURNING *",
          [id],
        );
        return action(changed.rows[0]!);
      }
      if (old.tool_name.startsWith("delete")) throw new AgendaError("ACTION_NOT_EDITABLE");
      const safe = jsonClone(patch) as Record<string, unknown>;
      if (
        !safe ||
        Array.isArray(safe) ||
        typeof safe !== "object" ||
        Object.keys(safe).some(
          (k) => ![...fields.event, ...fields.note, ...HEALTH_FIELDS, "text"].includes(k),
        )
      )
        throw new AgendaError("INVALID_AGENDA_INPUT");
      const before = old.tool_name.startsWith("create")
        ? undefined
        : old.tool_name.endsWith("Preference")
          ? await preferenceResource(tx, this.owner, old.args.id)
          : resource(await this.rawResource(tx, tableFor(old.tool_name), old.args.id));
      const normalized = this.normalize(
        old.tool_name,
        { ...old.args, ...safe },
        {
          sessionId: old.session_id ?? "deleted",
          requestId: "edit",
          input: "",
          referenceAt: this.clock().toISOString(),
          timeZone: old.time_zone,
        },
        before,
        false,
      );
      const result = await tx.query<ActionRow>(
        "UPDATE action_requests SET args=$2,args_hash=$3,preview=$4,before_data=$5,version=version+1,updated_at=now() WHERE id=$1 RETURNING *",
        [
          id,
          JSON.stringify(normalized.args),
          canonicalHash(normalized.args),
          JSON.stringify(normalized.preview),
          before ? JSON.stringify(before.data) : null,
        ],
      );
      return action(result.rows[0]!);
    });
  }
  /** Only called by an approved registered tool, with a host-owned action identity. */
  async commitAction(
    id: string,
    version: number,
    name: string,
    args: unknown,
  ): Promise<AgendaAction> {
    text(id, 128);
    revision(version);
    return this.db.transaction(async (tx) => {
      await this.lockOwner(tx);
      const r = await tx.query<ActionRow>(
        "SELECT * FROM action_requests WHERE id=$1 AND user_id=$2 FOR UPDATE",
        [id, this.owner],
      );
      const a = r.rows[0];
      if (!a) throw new AgendaError("ACTION_NOT_FOUND", 404);
      if (a.version !== version || a.tool_name !== name || a.args_hash !== canonicalHash(args))
        throw new AgendaError("ACTION_VERSION_CONFLICT", 409);
      if (a.status === "completed") return action(a);
      if (a.status !== "pending") throw new AgendaError("ACTION_NOT_PENDING", 409);
      if (a.expires_at <= this.clock()) throw new AgendaError("ACTION_EXPIRED", 409);
      if (name.endsWith("Preference")) {
        const store = new PgUserProfileStore(this.db),
          principal = { userId: this.owner };
        let resourceId: string;
        try {
          if (name === "createPreference") {
            const p = a.preview as PreferenceData;
            resourceId = (
              await store.put(
                principal,
                {
                  category: p.category,
                  key: p.key,
                  text: p.text,
                  expectedVersion: 0,
                  source: { kind: "user_direct" },
                },
                tx,
              )
            ).id;
          } else {
            const current = await preferenceResource(tx, this.owner, a.args.id);
            if (current.version !== a.args.expectedVersion) throw new ProfileConflictError();
            const p = current.data as PreferenceData;
            resourceId = current.id;
            if (name === "deletePreference")
              await store.forget(
                principal,
                { category: p.category, key: p.key },
                current.version,
                tx,
              );
            else
              await store.put(
                principal,
                {
                  category: p.category,
                  key: p.key,
                  text: (a.preview as PreferenceData).text,
                  expectedVersion: current.version,
                  source: { kind: "user_direct" },
                  expiresAt: p.expiresAt,
                },
                tx,
              );
          }
        } catch (error) {
          if (
            error instanceof ProfileConflictError ||
            (error instanceof AgendaError && error.code === "AGENDA_NOT_FOUND")
          )
            return action(
              (
                await tx.query<ActionRow>(
                  "UPDATE action_requests SET status='conflict',updated_at=now() WHERE id=$1 RETURNING *",
                  [id],
                )
              ).rows[0]!,
            );
          throw error;
        }
        return action(
          (
            await tx.query<ActionRow>(
              "UPDATE action_requests SET status='completed',result=$2,updated_at=now() WHERE id=$1 RETURNING *",
              [
                id,
                JSON.stringify({
                  resourceId,
                  ...(name === "deletePreference" ? { deleted: true } : {}),
                }),
              ],
            )
          ).rows[0]!,
        );
      }
      const table = tableFor(name);
      let resourceId = typeof a.args.id === "string" ? a.args.id : randomUUID();
      let existingEvent: ResourceRow | undefined;
      if (!name.startsWith("create")) {
        const existing = await tx.query<ResourceRow>(
          `SELECT * FROM ${table} WHERE id=$1 AND user_id=$2 FOR UPDATE`,
          [resourceId, this.owner],
        );
        if (!existing.rows[0] || existing.rows[0].version !== a.args.expectedVersion) {
          const changed = await tx.query<ActionRow>(
            "UPDATE action_requests SET status='conflict',updated_at=now() WHERE id=$1 RETURNING *",
            [id],
          );
          return action(changed.rows[0]!);
        }
        if (table === "agenda_events") existingEvent = existing.rows[0];
      }
      if (
        table === "agenda_events" &&
        !name.startsWith("delete") &&
        (name.startsWith("create") || a.args.scope === "occurrence")
      ) {
        const p = a.preview as EventData,
          now = this.clock();
        if (
          p.dateExpression < localDate(now.toISOString(), p.timeZone) ||
          (p.startAt && Date.parse(p.startAt) <= now.getTime())
        )
          throw new AgendaError("EVENT_TIME_IN_PAST");
        if (
          p.reminderMinutesBefore !== undefined &&
          Date.parse(p.startAt!) - p.reminderMinutesBefore * 60_000 <= now.getTime()
        )
          throw new AgendaError("REMINDER_TIME_IN_PAST");
      }
      if (table === "agenda_events" && a.args.scope === "occurrence") {
        const data = existingEvent!.data as EventData;
        const date = text(a.args.occurrenceDate, 10);
        occurrence(data, date);
        const changed = { ...data, excludedDates: [...(data.excludedDates ?? []), date] };
        await tx.query(
          "UPDATE agenda_events SET data=$3,version=version+1,updated_at=now() WHERE id=$1 AND user_id=$2",
          [resourceId, this.owner, JSON.stringify(changed)],
        );
        await syncReminders(
          tx,
          this.owner,
          resourceId,
          existingEvent!.version + 1,
          changed,
          this.clock(),
        );
        if (name.startsWith("update")) {
          resourceId = randomUUID();
          await tx.query("INSERT INTO agenda_events(id,user_id,data) VALUES($1,$2,$3)", [
            resourceId,
            this.owner,
            JSON.stringify(a.preview),
          ]);
          await syncReminders(tx, this.owner, resourceId, 1, a.preview as EventData, this.clock());
        }
      } else if (name.startsWith("create")) {
        if (table === "agenda_events") {
          const p = a.preview as EventData;
          if (
            p.dateExpression < localDate(this.clock().toISOString(), p.timeZone) ||
            (p.startAt && p.startAt <= this.clock().toISOString())
          )
            throw new AgendaError("EVENT_TIME_IN_PAST");
        }
        await tx.query(`INSERT INTO ${table}(id,user_id,data) VALUES($1,$2,$3)`, [
          resourceId,
          this.owner,
          JSON.stringify(a.preview),
        ]);
      } else if (name.startsWith("update"))
        await tx.query(
          `UPDATE ${table} SET data=$3,version=version+1,updated_at=now() WHERE id=$1 AND user_id=$2`,
          [resourceId, this.owner, JSON.stringify(a.preview)],
        );
      else {
        await tx.query(`DELETE FROM ${table} WHERE id=$1 AND user_id=$2`, [resourceId, this.owner]);
        await tx.query(
          "UPDATE action_requests SET args='{}',preview='{}',before_data=NULL,result=CASE WHEN result IS NULL THEN NULL ELSE result || '{\"deleted\":true}'::jsonb END,status=CASE WHEN status='pending' THEN 'cancelled' ELSE status END,updated_at=now() WHERE user_id=$1 AND (result->>'resourceId'=$2 OR args->>'id'=$2)",
          [this.owner, resourceId],
        );
      }
      if (table === "agenda_events" && a.args.scope !== "occurrence") {
        const data = name.startsWith("delete") ? undefined : (a.preview as EventData);
        if (
          data?.reminderMinutesBefore !== undefined &&
          (name.startsWith("create") || !data.repeatFrequency) &&
          Date.parse(data.startAt!) - data.reminderMinutesBefore * 60_000 <= this.clock().getTime()
        )
          throw new AgendaError("REMINDER_TIME_IN_PAST");
        await syncReminders(
          tx,
          this.owner,
          resourceId,
          name.startsWith("create") ? 1 : Number(a.args.expectedVersion) + 1,
          data,
          this.clock(),
        );
      }
      const result = await tx.query<ActionRow>(
        "UPDATE action_requests SET status='completed',result=$2,updated_at=now() WHERE id=$1 RETURNING *",
        [
          id,
          JSON.stringify({ resourceId, ...(name.startsWith("delete") ? { deleted: true } : {}) }),
        ],
      );
      return action(result.rows[0]!);
    });
  }
  async listEvents(from: string, to: string, cursor?: string) {
    dateRange(from, to);
    if (cursor) text(cursor, 128);
    const [afterId, afterDate] = cursor?.split(":") ?? [];
    if (afterDate && !/^\d{4}-\d{2}-\d{2}$/.test(afterDate))
      throw new AgendaError("INVALID_CALENDAR_CURSOR");
    const r = await this.db.query<ResourceRow>(
      `SELECT * FROM agenda_events WHERE user_id=$1 AND data->>'dateExpression'<=$3
      AND CASE WHEN data ? 'repeatFrequency' THEN data->>'repeatUntil'>=$2 WHEN data->>'precision'='date' AND data ? 'endDateExpression' THEN data->>'endDateExpression'>$2 ELSE COALESCE(data->>'endDateExpression',data->>'dateExpression')>=$2 END
      AND ($4::text IS NULL OR id>$4 OR ($5::boolean AND id=$4)) ORDER BY id LIMIT 101`,
      [this.owner, from, to, afterId ?? null, Boolean(afterDate)],
    );
    const items: (AgendaResource & { occurrenceDate?: string })[] = [];
    for (const row of r.rows.slice(0, 100)) {
      const item = resource(row),
        data = item.data as EventData;
      if (!data.repeatFrequency) {
        if (row.id !== afterId || !afterDate) items.push(item);
      } else
        for (const date of eventDates(data)) {
          if (date < from || date > to || (row.id === afterId && afterDate && date <= afterDate))
            continue;
          items.push({ ...item, data: occurrence(data, date), occurrenceDate: date });
          if (items.length > 100) break;
        }
      if (items.length > 100) break;
    }
    const last = items[99];
    return {
      items: items.slice(0, 100),
      nextCursor:
        items.length > 100
          ? `${last!.id}:${last!.occurrenceDate ?? last!.data.dateExpression}`
          : r.rows.length > 100
            ? r.rows[99]!.id
            : null,
    };
  }
  async searchNotes(query = "", cursor?: string) {
    query = text(query, 256, false);
    if (cursor) text(cursor, 128);
    const r = await this.db.query<ResourceRow>(
      `SELECT * FROM notes WHERE user_id=$1 AND ($2='' OR strpos(lower(data->>'content'),lower($2))>0 OR strpos(lower(data->>'title'),lower($2))>0 OR data->>'dateExpression'=$2) AND ($3::text IS NULL OR id>$3) ORDER BY id LIMIT 51`,
      [this.owner, query, cursor ?? null],
    );
    return {
      items: r.rows.slice(0, 50).map(resource),
      nextCursor: r.rows.length > 50 ? r.rows[49]!.id : null,
    };
  }
  async pruneExpiredDrafts(days = 1, limit = 100): Promise<number> {
    if (
      !Number.isSafeInteger(days) ||
      days < 1 ||
      days > 365 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 500
    )
      throw new AgendaError("INVALID_RETENTION_POLICY");
    const r = await this.db.query(
      `WITH expired AS (SELECT id FROM action_requests WHERE user_id=$1 AND status IN ('pending','cancelled','expired') AND expires_at<$2 AND (args<>'{}'::jsonb OR preview<>'{}'::jsonb) ORDER BY expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED) UPDATE action_requests SET status='expired',args='{}',preview='{}',before_data=NULL,updated_at=now() WHERE id IN (SELECT id FROM expired)`,
      [this.owner, new Date(this.clock().getTime() - days * 86400_000), limit],
    );
    return r.rowCount ?? 0;
  }
}
