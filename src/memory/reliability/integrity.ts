import type { PgMemoryDatabase } from "../persistence/database.js";

export interface MemoryIntegrityCheck {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly count: number;
}
export interface MemoryIntegrityReport {
  readonly inspectedAt: string;
  readonly healthy: boolean;
  readonly checks: readonly MemoryIntegrityCheck[];
}

/**
 * Read-only operational integrity scan. Emits counts ONLY — no content, identifiers or API keys.
 * Run from trusted service maintenance jobs; do not expose DB-global aggregates as LLM tools.
 */
export class PgMemoryIntegrityInspector {
  constructor(private readonly db: PgMemoryDatabase) {}

  async inspect(): Promise<MemoryIntegrityReport> {
    const result = await this.db.transaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const sql: { code: string; severity: "error" | "warning"; sql: string }[] = [
        {
          code: "COMPLETED_MISSING_MESSAGES",
          severity: "error" as const,
          sql: `SELECT COUNT(*)::int AS count FROM conversation_turns t WHERE t.status='completed' AND (
            (SELECT COUNT(*) FROM conversation_messages m WHERE m.turn_id=t.id AND m.role='user')<>1
            OR (SELECT COUNT(*) FROM conversation_messages m WHERE m.turn_id=t.id AND m.role='assistant')<>1)`,
        },
        {
          code: "INVALID_PROFILE_SOURCE",
          severity: "error" as const,
          sql: `SELECT COUNT(*)::int AS count FROM user_profile_facts p
            LEFT JOIN sessions s ON s.id=p.source_session_id AND s.user_id=p.user_id
            LEFT JOIN conversation_messages m ON m.id=p.source_message_id AND m.session_id=p.source_session_id
            WHERE p.source_kind='user_message' AND (s.id IS NULL OR m.id IS NULL OR m.role<>'user')`,
        },
        {
          code: "INVALID_CONTEXT_REVISION",
          severity: "error" as const,
          sql: `SELECT COUNT(*)::int AS count FROM agent_context_snapshots c
            JOIN sessions s ON s.id=c.session_id
            LEFT JOIN conversation_turns t ON t.id=c.last_turn_id AND t.session_id=c.session_id
            WHERE c.last_completed_seq>s.next_seq OR t.id IS NULL OR t.status<>'completed'
              OR NOT EXISTS(SELECT 1 FROM conversation_messages m
                WHERE m.session_id=c.session_id AND m.turn_id=c.last_turn_id
                  AND m.role='assistant' AND m.seq=c.last_completed_seq)`,
        },
        {
          code: "EXPIRED_PENDING_LEASES",
          severity: "warning" as const,
          sql: `SELECT COUNT(*)::int AS count FROM conversation_turns
            WHERE status='pending' AND lease_expires_at<=now()`,
        },
        {
          code: "STALE_AGENT_CONTEXTS",
          severity: "warning" as const,
          sql: `SELECT COUNT(*)::int AS count FROM agent_context_snapshots c WHERE
            c.last_completed_seq < (SELECT COALESCE(MAX(m.seq),0) FROM conversation_messages m
               JOIN conversation_turns t ON t.id=m.turn_id AND t.session_id=m.session_id
               WHERE m.session_id=c.session_id AND t.status='completed')`,
        },
      ];
      const domain = await tx.query<{ name: string | null }>(
        "SELECT to_regclass('action_requests')::text AS name",
      );
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('workflow_checkpoints')::text AS name",
          )
        ).rows[0]?.name
      )
        sql.push(
          {
            code: "INVALID_WORKFLOW_OWNER_OR_REVISION",
            severity: "error",
            sql: "SELECT count(*)::int AS count FROM workflow_checkpoints c JOIN sessions s ON s.id=c.session_id WHERE c.user_id<>s.user_id OR c.revision<>(c.snapshot->>'revision')::bigint OR c.session_id<>c.snapshot->>'sessionId' OR c.run_id<>c.snapshot->>'runId'",
          },
          {
            code: "UNCONFIRMED_WORKFLOW_STEP",
            severity: "warning",
            sql: "SELECT count(*)::int AS count FROM workflow_checkpoints WHERE snapshot->>'status'='running' AND snapshot->>'executionState'='executing'",
          },
          {
            code: "INVALID_BUSINESS_RESULT_OWNER",
            severity: "error",
            sql: "SELECT count(*)::int AS count FROM business_results b JOIN sessions s ON s.id=b.session_id WHERE b.user_id<>s.user_id OR b.kind<>b.data->>'kind'",
          },
        );
      if (domain.rows[0]?.name) {
        sql.push(
          {
            code: "INVALID_AGENDA_TIME",
            severity: "error",
            sql: "SELECT count(*)::int AS count FROM agenda_events WHERE NOT(data ? 'dateExpression') OR (data->>'precision'='time' AND NOT(data ? 'startAt'))",
          },
          {
            code: "INVALID_ACTION_RECEIPT",
            severity: "error",
            sql: "SELECT count(*)::int AS count FROM action_requests WHERE status='completed' AND (result IS NULL OR NOT(result ? 'resourceId'))",
          },
          {
            code: "EXPIRED_ACTION_DRAFTS",
            severity: "warning",
            sql: "SELECT count(*)::int AS count FROM action_requests WHERE status='pending' AND expires_at<=now()",
          },
        );
      }
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('reminder_jobs')::text AS name",
          )
        ).rows[0]?.name
      ) {
        sql.push(
          {
            code: "INVALID_REMINDER_OWNER_OR_VERSION",
            severity: "error",
            sql: "SELECT count(*)::int AS count FROM reminder_jobs j JOIN agenda_events e ON e.id=j.event_id WHERE e.user_id<>j.user_id OR (j.status IN ('pending','leased') AND e.version<>j.event_version)",
          },
          {
            code: "INVALID_NOTIFICATION_OWNER",
            severity: "error",
            sql: "SELECT count(*)::int AS count FROM notifications n JOIN reminder_jobs j ON j.id=n.job_id JOIN agenda_events e ON e.id=n.event_id WHERE n.user_id<>j.user_id OR n.user_id<>e.user_id",
          },
          {
            code: "INVALID_PUSH_DELIVERY_OWNER",
            severity: "error",
            sql: "SELECT count(*)::int AS count FROM notification_deliveries d JOIN notifications n ON n.id=d.notification_id JOIN push_subscriptions s ON s.id=d.subscription_id WHERE d.user_id<>n.user_id OR d.user_id<>s.user_id",
          },
        );
      }
      const checks: MemoryIntegrityCheck[] = [];
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('health_records')::text AS name",
          )
        ).rows[0]?.name
      )
        sql.push({
          code: "INVALID_HEALTH_RECORD",
          severity: "error",
          sql: "SELECT count(*)::int AS count FROM health_records WHERE data->>'kind' IS DISTINCT FROM 'health' OR data->>'metric' IS NULL OR data->>'metric' NOT IN ('blood_pressure','blood_glucose','weight','sleep','activity') OR NOT(data ?& ARRAY['unit','reading','values','dateExpression','measurementContext','source','timeZone','precision']) OR jsonb_typeof(data->'values') IS DISTINCT FROM 'array' OR data->>'unit'='' OR (data->>'precision'='time' AND NOT(data ? 'measuredAt'))",
        });
      for (const item of sql) {
        const q = await tx.query<{ count: number }>(item.sql);
        checks.push({ code: item.code, severity: item.severity, count: q.rows[0]?.count ?? 0 });
      }
      return checks;
    });
    return {
      inspectedAt: new Date().toISOString(),
      healthy: !result.some((c) => c.severity === "error" && c.count > 0),
      checks: result,
    };
  }
}
