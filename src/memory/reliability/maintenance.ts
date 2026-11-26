import type { PgMemoryDatabase } from "../persistence/database.js";
import type { MemoryPrincipal } from "../persistence/types.js";
import {
  MemoryReliabilityError,
  requireBatchSize,
  requireRetentionPolicy,
  trustedOwner,
} from "./policy.js";

export interface AccountPurgeReceipt {
  readonly deletedHealthRecords?: number;
  readonly deletedAgendaEvents?: number;
  readonly deletedNotes?: number;
  readonly deletedActions?: number;
  readonly deletedReminderJobs?: number;
  readonly deletedNotifications?: number;
  readonly deletedPushDevices?: number;
  readonly deletedPushDeliveries?: number;
  readonly deletedPlanningResults?: number;
  readonly deletedWorkflowTasks?: number;
  readonly userId: string;
  readonly deletedSessions: number;
  readonly deletedMessages: number;
  readonly deletedProfiles: number;
  readonly deletedContexts: number;
}

/**
 * Backend-only maintenance API. The authenticated application supplies the principal.
 * NEVER register these operations as ordinary LLM tools.
 */
export class PgMemoryMaintenance {
  constructor(private readonly db: PgMemoryDatabase) {}

  /** Redact expired draft bodies; completed idempotency receipts remain intact. */
  async pruneExpiredAgendaDrafts(
    p: MemoryPrincipal,
    options: { days: number; limit?: number },
  ): Promise<number> {
    const owner = trustedOwner(p);
    const limit = options.limit ?? 100;
    requireRetentionPolicy({ days: options.days, limit });
    const domain = await this.db.query<{ name: string | null }>(
      "SELECT to_regclass('action_requests')::text AS name",
    );
    if (!domain.rows[0]?.name) return 0;
    const r = await this.db.query(
      `WITH expired AS (SELECT id FROM action_requests WHERE user_id=$1 AND status IN ('pending','cancelled','expired') AND expires_at<now()-($2::int * INTERVAL '1 day') AND (args<>'{}'::jsonb OR preview<>'{}'::jsonb) ORDER BY expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED) UPDATE action_requests SET status='expired',args='{}',preview='{}',before_data=NULL,updated_at=now() WHERE id IN (SELECT id FROM expired)`,
      [owner, options.days, limit],
    );
    return r.rowCount ?? 0;
  }

  /**
   * Physically remove an account and its linked records in a single transaction.
   * Refuses while any turn is pending: cancellation is NOT proof of tool rollback.
   * FK ON DELETE CASCADE covers M1 messages/turns, M2 contexts, M3 profiles/suppressions/audit.
   * A backup, replica, external log or previously issued model prompt is OUTSIDE this DB transaction.
   */
  async purgeMyAccount(p: MemoryPrincipal): Promise<AccountPurgeReceipt> {
    const owner = trustedOwner(p);
    return this.db.transaction(async (tx) => {
      const user = await tx.query<{ id: string }>("SELECT id FROM users WHERE id=$1 FOR UPDATE", [
        owner,
      ]);
      if (!user.rows[0]) throw new MemoryReliabilityError("ACCOUNT_NOT_FOUND");
      // Lock children in canonical order before inspecting pending work / deleting.
      await tx.query("SELECT id FROM sessions WHERE user_id=$1 ORDER BY id FOR UPDATE", [owner]);
      const pending = await tx.query(
        "SELECT 1 FROM conversation_turns t JOIN sessions s ON s.id=t.session_id WHERE s.user_id=$1 AND t.status='pending' LIMIT 1",
        [owner],
      );
      if (pending.rows.length !== 0) throw new MemoryReliabilityError("ACCOUNT_HAS_PENDING_TURNS");
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('workflow_checkpoints')::text AS name",
          )
        ).rows[0]?.name
      ) {
        const uncertain = await tx.query(
          "SELECT 1 FROM workflow_checkpoints WHERE user_id=$1 AND snapshot->>'status'='running' AND snapshot->>'executionState'='executing' LIMIT 1",
          [owner],
        );
        if (uncertain.rows.length) throw new MemoryReliabilityError("ACCOUNT_HAS_PENDING_WORKFLOW");
      }
      const counts = await tx.query<{
        sessions: number;
        messages: number;
        profiles: number;
        contexts: number;
      }>(
        `SELECT
        (SELECT COUNT(*)::int FROM sessions WHERE user_id=$1) AS sessions,
        (SELECT COUNT(*)::int FROM conversation_messages m JOIN sessions s ON s.id=m.session_id WHERE s.user_id=$1) AS messages,
        (SELECT COUNT(*)::int FROM user_profile_facts WHERE user_id=$1) AS profiles,
        (SELECT COUNT(*)::int FROM agent_context_snapshots c JOIN sessions s ON s.id=c.session_id WHERE s.user_id=$1) AS contexts`,
        [owner],
      );
      const before = counts.rows[0]!;
      const domain = await tx.query<{ name: string | null }>(
        "SELECT to_regclass('action_requests')::text AS name",
      );
      let agendaCounts:
        { deletedAgendaEvents: number; deletedNotes: number; deletedActions: number } | undefined;
      if (domain.rows[0]?.name) {
        const q = await tx.query<{ events: number; notes: number; actions: number }>(
          "SELECT (SELECT count(*)::int FROM agenda_events WHERE user_id=$1) AS events,(SELECT count(*)::int FROM notes WHERE user_id=$1) AS notes,(SELECT count(*)::int FROM action_requests WHERE user_id=$1) AS actions",
          [owner],
        );
        agendaCounts = {
          deletedAgendaEvents: q.rows[0]!.events,
          deletedNotes: q.rows[0]!.notes,
          deletedActions: q.rows[0]!.actions,
        };
      }
      let reminderCounts: Partial<AccountPurgeReceipt> = {};
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('reminder_jobs')::text AS name",
          )
        ).rows[0]?.name
      ) {
        const counts = await tx.query<{
          jobs: number;
          notifications: number;
          devices: number;
          deliveries: number;
        }>(
          "SELECT (SELECT count(*)::int FROM reminder_jobs WHERE user_id=$1) AS jobs,(SELECT count(*)::int FROM notifications WHERE user_id=$1) AS notifications,(SELECT count(*)::int FROM push_subscriptions WHERE user_id=$1) AS devices,(SELECT count(*)::int FROM notification_deliveries WHERE user_id=$1) AS deliveries",
          [owner],
        );
        const c = counts.rows[0]!;
        reminderCounts = {
          deletedReminderJobs: c.jobs,
          deletedNotifications: c.notifications,
          deletedPushDevices: c.devices,
          deletedPushDeliveries: c.deliveries,
        };
      }
      let planningCounts: Partial<AccountPurgeReceipt> = {};
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('business_results')::text AS name",
          )
        ).rows[0]?.name
      ) {
        const c = await tx.query<{ results: number; tasks: number }>(
          "SELECT (SELECT count(*)::int FROM business_results WHERE user_id=$1) AS results,(SELECT count(*)::int FROM workflow_checkpoints WHERE user_id=$1) AS tasks",
          [owner],
        );
        planningCounts = {
          deletedPlanningResults: c.rows[0]!.results,
          deletedWorkflowTasks: c.rows[0]!.tasks,
        };
      }
      let healthCounts: Partial<AccountPurgeReceipt> = {};
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('health_records')::text AS name",
          )
        ).rows[0]?.name
      ) {
        const c = await tx.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM health_records WHERE user_id=$1",
          [owner],
        );
        healthCounts = { deletedHealthRecords: c.rows[0]!.count };
      }
      const deleted = await tx.query("DELETE FROM users WHERE id=$1", [owner]);
      if (deleted.rowCount !== 1) throw new MemoryReliabilityError("ACCOUNT_PURGE_NOT_CONFIRMED");
      return {
        userId: owner,
        ...agendaCounts,
        ...reminderCounts,
        ...planningCounts,
        ...healthCounts,
        deletedSessions: before.sessions,
        deletedMessages: before.messages,
        deletedProfiles: before.profiles,
        deletedContexts: before.contexts,
      };
    });
  }

  /** Tenant-scoped bounded cleanup. Only archived, old, non-running sessions qualify. */
  async pruneNotifications(p: MemoryPrincipal, days = 90, limit = 200) {
    const owner = trustedOwner(p);
    requireRetentionPolicy({ days, limit });
    const r = await this.db.query(
      `WITH old AS (SELECT id FROM notifications WHERE user_id=$1 AND status IN ('read','missed','cancelled') AND created_at<now()-($2::int*interval '1 day') ORDER BY created_at,id LIMIT $3 FOR UPDATE SKIP LOCKED)
      DELETE FROM notifications WHERE id IN (SELECT id FROM old)`,
      [owner, days, limit],
    );
    return r.rowCount ?? 0;
  }
  async pruneArchivedSessions(
    p: MemoryPrincipal,
    options: { days: number; limit?: number },
  ): Promise<number> {
    const owner = trustedOwner(p);
    const policy = { days: options.days, limit: options.limit ?? 50 };
    requireRetentionPolicy(policy);
    return this.db.transaction(async (tx) => {
      // Match M3's owner -> child lock order before a session cascade touches profiles.
      await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [owner]);
      const workflowSafe = (
        await tx.query<{ name: string | null }>(
          "SELECT to_regclass('workflow_checkpoints')::text AS name",
        )
      ).rows[0]?.name
        ? "AND NOT EXISTS(SELECT 1 FROM workflow_checkpoints w WHERE w.session_id=s.id AND w.snapshot->>'status'='running' AND w.snapshot->>'executionState'='executing')"
        : "";
      const selected = await tx.query<{ id: string }>(
        `
        SELECT s.id FROM sessions s
        WHERE s.user_id=$1 AND s.status='archived'
          AND s.updated_at < now() - ($2::int * interval '1 day')
          AND NOT EXISTS(SELECT 1 FROM conversation_turns t WHERE t.session_id=s.id AND t.status='pending')
          ${workflowSafe}
        ORDER BY s.updated_at, s.id LIMIT $3 FOR UPDATE OF s SKIP LOCKED
      `,
        [owner, policy.days, policy.limit],
      );
      const ids = selected.rows.map((r) => r.id);
      if (ids.length === 0) return 0;
      // Recheck still not pending (a competing writer can only acquire session lock after us).
      const result = await tx.query(
        `DELETE FROM sessions s
        WHERE s.user_id=$1 AND s.id=ANY($2::text[])
          AND s.status='archived'
          AND NOT EXISTS(SELECT 1 FROM conversation_turns t WHERE t.session_id=s.id AND t.status='pending')`,
        [owner, ids],
      );
      if (result.rowCount !== ids.length)
        throw new MemoryReliabilityError("RETENTION_CONCURRENT_MODIFICATION");
      return result.rowCount;
    });
  }

  /** A bounded stale-lease sweep; no replay of external tools. Safe across instances. */
  async interruptExpiredTurns(limit = 200): Promise<number> {
    requireBatchSize(limit);
    const r = await this.db.query(
      `WITH expired AS (
      SELECT id FROM conversation_turns
      WHERE status='pending' AND lease_expires_at <= now()
      ORDER BY lease_expires_at, id LIMIT $1 FOR UPDATE SKIP LOCKED
    ) UPDATE conversation_turns t SET
      status='interrupted', error_code='LEASE_EXPIRED', lease_owner=NULL,
      lease_expires_at=NULL, updated_at=now()
    FROM expired WHERE t.id=expired.id AND t.status='pending' AND t.lease_expires_at<=now()`,
      [limit],
    );
    return r.rowCount ?? 0;
  }

  /** Expired profiles are removed, NOT suppressed: expiry differs from a user forget request. */
  async purgeExpiredProfiles(limit = 200): Promise<number> {
    requireBatchSize(limit);
    const r = await this.db.query(
      `WITH owners AS MATERIALIZED (
      SELECT u.id FROM users u
      WHERE EXISTS (SELECT 1 FROM user_profile_facts p WHERE p.user_id=u.id AND p.expires_at<=now())
      ORDER BY u.id LIMIT $1 FOR UPDATE OF u SKIP LOCKED
    ), expired AS (
      SELECT p.id FROM user_profile_facts p JOIN owners u ON u.id=p.user_id
      WHERE p.expires_at<=now()
      ORDER BY p.expires_at, p.id LIMIT $1 FOR UPDATE OF p SKIP LOCKED
    ) DELETE FROM user_profile_facts p USING expired WHERE p.id=expired.id AND p.expires_at<=now()`,
      [limit],
    );
    return r.rowCount ?? 0;
  }
}
