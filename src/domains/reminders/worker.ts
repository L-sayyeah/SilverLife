import { randomUUID } from "node:crypto";
import type { PgMemoryDatabase } from "../../memory/persistence/database.ts";
import type { PushSender } from "./push.ts";

/** Short DB leases; network requests never run inside a transaction. */
export class ReminderWorker {
  readonly id = randomUUID();
  constructor(
    readonly db: PgMemoryDatabase,
    readonly options: {
      clock?: () => Date;
      sender?: PushSender;
      batchSize?: number;
      owner?: string;
    } = {},
  ) {
    if (
      options.batchSize !== undefined &&
      (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 100)
    )
      throw new Error("INVALID_REMINDER_BATCH_SIZE");
  }
  private now() {
    return this.options.clock?.() ?? new Date();
  }
  async claimJobs() {
    const now = this.now();
    return (
      await this.db.query(
        `WITH due AS (SELECT id FROM reminder_jobs WHERE ($4::text IS NULL OR user_id=$4) AND due_at<=$1 AND (status='pending' OR (status='leased' AND lease_expires_at<=$1)) ORDER BY due_at,id LIMIT $2 FOR UPDATE SKIP LOCKED)
      UPDATE reminder_jobs j SET status='leased',lease_owner=$3,lease_expires_at=$1+interval '90 seconds',attempts=attempts+1 FROM due WHERE j.id=due.id RETURNING j.id,j.user_id`,
        [now, this.options.batchSize ?? 20, this.id, this.options.owner ?? null],
      )
    ).rows;
  }
  async processJob(id: string, owner: string) {
    return this.db.transaction(async (tx) => {
      const u = await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      if (!u.rows.length) return;
      const r = await tx.query(
        "SELECT * FROM reminder_jobs WHERE id=$1 AND user_id=$2 AND status='leased' AND lease_owner=$3 AND lease_expires_at>$4 FOR UPDATE",
        [id, owner, this.id, this.now()],
      );
      const j = r.rows[0];
      if (!j) return;
      const e = await tx.query("SELECT version FROM agenda_events WHERE id=$1 AND user_id=$2", [
        j.event_id,
        owner,
      ]);
      if (e.rows[0]?.version !== j.event_version) {
        await tx.query(
          "UPDATE reminder_jobs SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL WHERE id=$1",
          [id],
        );
        return;
      }
      const missed = j.expires_at <= this.now();
      const n = await tx.query(
        `INSERT INTO notifications(id,user_id,job_id,event_id,event_version,occurrence_date,due_at,status,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(job_id) DO UPDATE SET job_id=EXCLUDED.job_id RETURNING id`,
        [
          randomUUID(),
          owner,
          id,
          j.event_id,
          j.event_version,
          j.occurrence_date,
          j.due_at,
          missed ? "missed" : "unread",
          this.now(),
        ],
      );
      if (!missed && this.options.sender)
        await tx.query(
          `INSERT INTO notification_deliveries(id,user_id,notification_id,subscription_id,next_attempt_at)
        SELECT gen_random_uuid()::text,$1,$2,id,$3 FROM push_subscriptions WHERE user_id=$1 AND active ON CONFLICT(notification_id,subscription_id) DO NOTHING`,
          [owner, n.rows[0]!.id, this.now()],
        );
      await tx.query(
        "UPDATE reminder_jobs SET status=$2,lease_owner=NULL,lease_expires_at=NULL WHERE id=$1",
        [id, missed ? "missed" : "notified"],
      );
    });
  }
  async deliver() {
    if (!this.options.sender) {
      await this.expireDeliveries();
      return;
    }
    const now = this.now();
    const rows = (
      await this.db.query(
        `WITH due AS (SELECT d.id FROM notification_deliveries d JOIN notifications n ON n.id=d.notification_id JOIN reminder_jobs j ON j.id=n.job_id
      WHERE ((d.status IN ('pending','unknown') AND d.next_attempt_at<=$1) OR (d.status='leased' AND d.lease_expires_at<=$1))
      AND ($4::text IS NULL OR d.user_id=$4) AND d.attempts<3 AND j.expires_at>$1 AND n.status<>'cancelled' ORDER BY d.next_attempt_at,d.id LIMIT $2 FOR UPDATE OF d SKIP LOCKED)
      UPDATE notification_deliveries d SET status='leased',lease_owner=$3,lease_expires_at=$1+interval '90 seconds',attempts=attempts+1 FROM due WHERE d.id=due.id RETURNING d.id,d.user_id`,
        [now, this.options.batchSize ?? 20, this.id, this.options.owner ?? null],
      )
    ).rows;
    for (let i = 0; i < rows.length; i += 4)
      await Promise.all(rows.slice(i, i + 4).map((r) => this.sendOne(r.id, r.user_id)));
    await this.expireDeliveries();
  }
  private async expireDeliveries() {
    await this.db.query(
      `UPDATE notification_deliveries d SET status=CASE WHEN d.status IN ('unknown','leased') THEN 'unknown' ELSE 'failed' END,last_code=COALESCE(last_code,'EXPIRED'),lease_owner=NULL,lease_expires_at=NULL
      FROM notifications n,reminder_jobs j WHERE ($2::text IS NULL OR d.user_id=$2) AND d.notification_id=n.id AND n.job_id=j.id AND d.status IN ('pending','leased','unknown') AND (j.expires_at<=$1 OR d.attempts>=3) AND (d.lease_expires_at IS NULL OR d.lease_expires_at<=$1)`,
      [this.now(), this.options.owner ?? null],
    );
  }
  async sendOne(id: string, owner: string) {
    const r = await this.db.query(
      `SELECT d.*,s.endpoint,s.p256dh,s.auth,j.expires_at FROM notification_deliveries d
      JOIN push_subscriptions s ON s.id=d.subscription_id AND s.user_id=d.user_id AND s.active
      JOIN notifications n ON n.id=d.notification_id AND n.user_id=d.user_id AND n.status<>'cancelled'
      JOIN reminder_jobs j ON j.id=n.job_id AND j.status='notified'
      JOIN agenda_events e ON e.id=n.event_id AND e.user_id=d.user_id AND e.version=n.event_version
      WHERE d.id=$1 AND d.user_id=$2 AND d.status='leased' AND d.lease_owner=$3 AND d.lease_expires_at>$4 AND j.expires_at>$4`,
      [id, owner, this.id, this.now()],
    );
    const d = r.rows[0];
    if (!d) {
      await this.db.query(
        "UPDATE notification_deliveries SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL WHERE id=$1 AND status='leased' AND lease_owner=$2",
        [id, this.id],
      );
      return;
    }
    let status = "accepted",
      code = "ACCEPTED";
    try {
      await this.options.sender!(
        { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
        { notificationId: d.notification_id, subscriptionId: d.subscription_id },
        Math.floor((d.expires_at.getTime() - this.now().getTime()) / 1000),
      );
    } catch (error) {
      const http = (error as { statusCode?: number })?.statusCode;
      code = http ? `HTTP_${http}` : "NETWORK_UNKNOWN";
      status =
        http === 404 || http === 410 || (http && http >= 400 && http < 500 && http !== 429)
          ? "failed"
          : http
            ? "pending"
            : "unknown";
      if (http === 404 || http === 410)
        await this.db.query(
          "UPDATE push_subscriptions SET active=false,updated_at=now() WHERE id=$1 AND user_id=$2",
          [d.subscription_id, owner],
        );
    }
    await this.db.query(
      `UPDATE notification_deliveries SET status=$3,last_code=$4,accepted_at=CASE WHEN $3='accepted' THEN $5 ELSE accepted_at END,next_attempt_at=$5+interval '30 seconds',lease_owner=NULL,lease_expires_at=NULL WHERE id=$1 AND lease_owner=$2 AND status='leased'`,
      [id, this.id, status, code, this.now()],
    );
  }
  async tick() {
    await this.db.query(
      "INSERT INTO reminder_workers(id,heartbeat_at) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET heartbeat_at=$2",
      [this.id, this.now()],
    );
    for (const j of await this.claimJobs()) await this.processJob(j.id, j.user_id);
    await this.deliver();
    await this.db.query("DELETE FROM reminder_workers WHERE heartbeat_at<$1", [
      new Date(this.now().getTime() - 86400_000),
    ]);
  }
  async stop() {
    await this.db.query("DELETE FROM reminder_workers WHERE id=$1", [this.id]);
  }
}
