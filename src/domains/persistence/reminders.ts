import type { PoolClient } from "pg";

export async function migrateReminders(tx: PoolClient) {
  await tx.query(`
    CREATE TABLE reminder_jobs (
      id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL REFERENCES agenda_events(id) ON DELETE CASCADE,
      event_version INTEGER NOT NULL,occurrence_date TEXT NOT NULL,
      due_at TIMESTAMPTZ NOT NULL,expires_at TIMESTAMPTZ NOT NULL,
      job_key TEXT NOT NULL,snooze_minutes INTEGER, status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','leased','notified','missed','cancelled')),
      lease_owner TEXT,lease_expires_at TIMESTAMPTZ,attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),UNIQUE(user_id,job_key)
    );
    CREATE INDEX reminder_jobs_due ON reminder_jobs(due_at,id) WHERE status IN ('pending','leased');
    CREATE TABLE notifications (
      id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL UNIQUE REFERENCES reminder_jobs(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL REFERENCES agenda_events(id) ON DELETE CASCADE,
      event_version INTEGER NOT NULL,occurrence_date TEXT NOT NULL,due_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('unread','read','missed','cancelled')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),read_at TIMESTAMPTZ
    );
    CREATE INDEX notifications_owner_recent ON notifications(user_id,created_at DESC,id);
    CREATE TABLE push_subscriptions (
      id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,p256dh TEXT NOT NULL,auth TEXT NOT NULL,
      label TEXT NOT NULL,active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE notification_deliveries (
      id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
      subscription_id TEXT NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','leased','accepted','unknown','failed','cancelled')),
      attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      lease_owner TEXT,lease_expires_at TIMESTAMPTZ,last_code TEXT,
      accepted_at TIMESTAMPTZ,clicked_at TIMESTAMPTZ,
      UNIQUE(notification_id,subscription_id)
    );
    CREATE INDEX notification_deliveries_due ON notification_deliveries(next_attempt_at,id) WHERE status IN ('pending','leased','unknown');
    CREATE TABLE reminder_workers(id TEXT PRIMARY KEY,heartbeat_at TIMESTAMPTZ NOT NULL);
    CREATE TABLE web_auth_sessions (
      token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      csrf TEXT NOT NULL,expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE web_login_attempts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      attempts INTEGER NOT NULL DEFAULT 0,window_start TIMESTAMPTZ NOT NULL DEFAULT now(),locked_until TIMESTAMPTZ
    );
    INSERT INTO silverlife_domain_migrations(version) VALUES (2);
  `);
}
