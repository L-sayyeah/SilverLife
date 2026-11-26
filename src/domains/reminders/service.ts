import { randomUUID } from "node:crypto";
import type { PgMemoryDatabase } from "../../memory/persistence/database.ts";
import { assertIdentity } from "../../memory/persistence/types.ts";
import { AgendaError } from "../agenda/types.ts";
import { validateDevice } from "./push.ts";

export class ReminderService {
  constructor(
    readonly db: PgMemoryDatabase,
    readonly owner: string,
    readonly clock = () => new Date(),
  ) {
    assertIdentity(owner, "USER_ID");
  }
  async status() {
    const r = await this.db.query<{ last_seen: Date | null }>(
      "SELECT max(heartbeat_at) AS last_seen FROM reminder_workers",
    );
    const at = r.rows[0]?.last_seen;
    return {
      workerRunning: Boolean(
        at &&
        this.clock().getTime() - at.getTime() >= -5000 &&
        this.clock().getTime() - at.getTime() < 90_000,
      ),
      lastSeen: at?.toISOString() ?? null,
      graceMinutes: 15,
    };
  }
  async list(cursor?: string) {
    if (cursor) assertIdentity(cursor, "CURSOR");
    const r = await this.db.query(
      `SELECT n.id,n.status,n.due_at,n.occurrence_date,n.event_id,n.created_at,n.read_at,e.data,
      (SELECT count(*)::int FROM notification_deliveries d WHERE d.notification_id=n.id AND d.status='accepted') AS push_accepted,
      (SELECT count(*)::int FROM notification_deliveries d WHERE d.notification_id=n.id AND d.status='unknown') AS push_unknown,
      (SELECT count(*)::int FROM notification_deliveries d WHERE d.notification_id=n.id AND d.status='failed') AS push_failed
      FROM notifications n JOIN agenda_events e ON e.id=n.event_id AND e.user_id=n.user_id
      WHERE n.user_id=$1 AND ($2::text IS NULL OR (n.created_at,n.id)<(SELECT created_at,id FROM notifications WHERE user_id=$1 AND id=$2)) ORDER BY n.created_at DESC,n.id DESC LIMIT 51`,
      [this.owner, cursor ?? null],
    );
    const count = await this.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND status='unread'",
      [this.owner],
    );
    return {
      items: r.rows.slice(0, 50).map((r) => ({
        id: r.id,
        status: r.status,
        dueAt: r.due_at.toISOString(),
        date: r.occurrence_date,
        eventId: r.event_id,
        title: r.data.title,
        time: r.data.time ?? null,
        pushAccepted: r.push_accepted,
        pushUnknown: r.push_unknown,
        pushFailed: r.push_failed,
        createdAt: r.created_at.toISOString(),
      })),
      unread: count.rows[0]!.n,
      nextCursor: r.rows.length > 50 ? r.rows[49]!.id : null,
    };
  }
  async get(id: string) {
    assertIdentity(id, "NOTIFICATION_ID");
    const r = await this.db.query(
      "SELECT id,event_id,occurrence_date,status FROM notifications WHERE id=$1 AND user_id=$2",
      [id, this.owner],
    );
    const n = r.rows[0];
    if (!n) throw new AgendaError("NOTIFICATION_NOT_FOUND", 404);
    return { id: n.id, eventId: n.event_id, date: n.occurrence_date, status: n.status };
  }
  async read(id: string) {
    assertIdentity(id, "NOTIFICATION_ID");
    const r = await this.db.query(
      "UPDATE notifications SET status=CASE WHEN status='unread' THEN 'read' ELSE status END,read_at=COALESCE(read_at,$3) WHERE id=$1 AND user_id=$2 RETURNING id",
      [id, this.owner, this.clock()],
    );
    if (!r.rowCount) throw new AgendaError("NOTIFICATION_NOT_FOUND", 404);
    return { ok: true };
  }
  async snooze(id: string, minutes: number, requestId: string) {
    assertIdentity(id, "NOTIFICATION_ID");
    assertIdentity(requestId, "REQUEST_ID");
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
      throw new AgendaError("INVALID_SNOOZE");
    return this.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [this.owner]);
      const r = await tx.query(
        `SELECT n.*,e.version FROM notifications n JOIN agenda_events e ON e.id=n.event_id AND e.user_id=n.user_id WHERE n.id=$1 AND n.user_id=$2 FOR UPDATE OF n`,
        [id, this.owner],
      );
      const n = r.rows[0];
      if (!n) throw new AgendaError("NOTIFICATION_NOT_FOUND", 404);
      if (n.status === "cancelled" || n.version !== n.event_version)
        throw new AgendaError("REMINDER_CANCELLED", 409);
      const key = `snooze:${id}:${requestId}`;
      const old = await tx.query(
        "SELECT id,due_at,snooze_minutes FROM reminder_jobs WHERE user_id=$1 AND job_key=$2",
        [this.owner, key],
      );
      if (old.rows[0]) {
        if (old.rows[0].snooze_minutes !== minutes)
          throw new AgendaError("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT", 409);
        return { id: old.rows[0].id, dueAt: old.rows[0].due_at.toISOString() };
      }
      const count = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM reminder_jobs WHERE user_id=$1 AND job_key LIKE $2",
        [this.owner, `snooze:${id}:%`],
      );
      if (count.rows[0]!.n >= 10) throw new AgendaError("SNOOZE_LIMIT_REACHED", 429);
      const due = new Date(this.clock().getTime() + minutes * 60_000),
        job = randomUUID();
      await tx.query(
        `INSERT INTO reminder_jobs(id,user_id,event_id,event_version,occurrence_date,due_at,expires_at,job_key,snooze_minutes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          job,
          this.owner,
          n.event_id,
          n.event_version,
          n.occurrence_date,
          due,
          new Date(due.getTime() + 900_000),
          key,
          minutes,
        ],
      );
      await tx.query(
        "UPDATE notifications SET status=CASE WHEN status='unread' THEN 'read' ELSE status END,read_at=COALESCE(read_at,$2) WHERE id=$1",
        [id, this.clock()],
      );
      return { id: job, dueAt: due.toISOString() };
    });
  }
  async devices() {
    return (
      await this.db.query(
        "SELECT id,label,active,created_at FROM push_subscriptions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20",
        [this.owner],
      )
    ).rows.map((r) => ({
      id: r.id,
      label: r.label,
      active: r.active,
      createdAt: r.created_at.toISOString(),
    }));
  }
  async subscribe(input: unknown, label: string) {
    const device = validateDevice(input);
    if (typeof label !== "string" || !label.trim() || label.length > 80)
      throw new AgendaError("INVALID_DEVICE_LABEL");
    return this.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [this.owner]);
      const existing = await tx.query(
        "SELECT id,user_id FROM push_subscriptions WHERE endpoint=$1",
        [device.endpoint],
      );
      if (existing.rows[0] && existing.rows[0].user_id !== this.owner)
        throw new AgendaError("PUSH_DEVICE_ALREADY_BOUND", 409);
      const count = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id=$1",
        [this.owner],
      );
      if (!existing.rows.length && count.rows[0]!.n >= 20)
        throw new AgendaError("PUSH_DEVICE_LIMIT", 429);
      const r = await tx.query(
        `INSERT INTO push_subscriptions(id,user_id,endpoint,p256dh,auth,label) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(endpoint) DO UPDATE SET p256dh=$4,auth=$5,label=$6,active=true,updated_at=now() WHERE push_subscriptions.user_id=$2 RETURNING id`,
        [
          randomUUID(),
          this.owner,
          device.endpoint,
          device.keys.p256dh,
          device.keys.auth,
          label.trim(),
        ],
      );
      return { id: r.rows[0]!.id };
    });
  }
  async unsubscribe(id: string) {
    assertIdentity(id, "DEVICE_ID");
    return this.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [this.owner]);
      const r = await tx.query(
        "DELETE FROM push_subscriptions WHERE id=$1 AND user_id=$2 RETURNING id",
        [id, this.owner],
      );
      if (!r.rowCount) throw new AgendaError("DEVICE_NOT_FOUND", 404);
      return { ok: true };
    });
  }
  async clicked(id: string, deviceId: string) {
    assertIdentity(id, "NOTIFICATION_ID");
    assertIdentity(deviceId, "DEVICE_ID");
    await this.db.query(
      "UPDATE notification_deliveries SET clicked_at=COALESCE(clicked_at,$4) WHERE user_id=$1 AND notification_id=$2 AND subscription_id=$3",
      [this.owner, id, deviceId, this.clock()],
    );
    return this.read(id);
  }
}
