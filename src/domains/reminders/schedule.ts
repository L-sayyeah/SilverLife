import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { AgendaError, type EventData } from "../agenda/types.ts";
import { dateRange, instant } from "../agenda/time.ts";

export function addDays(date: string, days: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86400_000).toISOString().slice(0, 10);
}
/** Local dates retain their wall time across DST. No guessed offset or infinite series. */
export function eventDates(data: EventData): string[] {
  if (!data.repeatFrequency) return [data.dateExpression];
  if (!data.repeatUntil || !["daily", "weekly"].includes(data.repeatFrequency))
    throw new AgendaError("REPEAT_END_REQUIRED");
  dateRange(data.dateExpression, data.repeatUntil);
  const dates: string[] = [];
  for (
    let date = data.dateExpression;
    date <= data.repeatUntil;
    date = addDays(date, data.repeatFrequency === "daily" ? 1 : 7)
  )
    if (!data.excludedDates?.includes(date)) dates.push(date);
  return dates;
}
export function occurrence(data: EventData, date: string): EventData {
  const delta = (Date.parse(date) - Date.parse(data.dateExpression)) / 86400_000;
  if (
    !data.repeatFrequency
      ? date !== data.dateExpression
      : !Number.isInteger(delta) ||
        delta < 0 ||
        date > data.repeatUntil! ||
        delta % (data.repeatFrequency === "daily" ? 1 : 7) !== 0 ||
        data.excludedDates?.includes(date)
  )
    throw new AgendaError("OCCURRENCE_NOT_FOUND", 404);
  const days = data.endDateExpression
    ? Math.round((Date.parse(data.endDateExpression) - Date.parse(data.dateExpression)) / 86400_000)
    : 0;
  return {
    ...data,
    dateExpression: date,
    ...(data.endDateExpression ? { endDateExpression: addDays(date, days) } : {}),
    ...(data.time ? { startAt: instant(date, data.time, data.timeZone) } : {}),
    ...(data.endTime ? { endAt: instant(addDays(date, days), data.endTime, data.timeZone) } : {}),
  };
}
export async function syncReminders(
  tx: PoolClient,
  owner: string,
  eventId: string,
  version: number,
  data?: EventData,
  now = new Date(),
) {
  await tx.query(
    "UPDATE reminder_jobs SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL WHERE event_id=$1 AND user_id=$2 AND status<>'cancelled'",
    [eventId, owner],
  );
  await tx.query("UPDATE notifications SET status='cancelled' WHERE event_id=$1 AND user_id=$2", [
    eventId,
    owner,
  ]);
  await tx.query(
    "UPDATE notification_deliveries SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL WHERE user_id=$1 AND notification_id IN (SELECT id FROM notifications WHERE event_id=$2) AND status IN ('pending','leased','unknown')",
    [owner, eventId],
  );
  if (data?.reminderMinutesBefore === undefined) return;
  if (!data.time) throw new AgendaError("REMINDER_TIME_REQUIRED");
  const jobs = [];
  for (const date of eventDates(data)) {
    const due = new Date(
      Date.parse(instant(date, data.time, data.timeZone)) - data.reminderMinutesBefore * 60_000,
    );
    if (due <= now) continue;
    jobs.push({
      id: randomUUID(),
      date,
      due: due.toISOString(),
      job_key: `${eventId}:${version}:${date}`,
    });
  }
  if (jobs.length)
    await tx.query(
      `INSERT INTO reminder_jobs(id,user_id,event_id,event_version,occurrence_date,due_at,expires_at,job_key)
    SELECT x.id,$1,$2,$3,x.date,x.due::timestamptz,x.due::timestamptz+interval '15 minutes',x.job_key
    FROM jsonb_to_recordset($4::jsonb) AS x(id text,date text,due text,job_key text) ON CONFLICT(user_id,job_key) DO NOTHING`,
      [owner, eventId, version, JSON.stringify(jobs)],
    );
}
