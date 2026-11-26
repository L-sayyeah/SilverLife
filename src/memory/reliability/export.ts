import type { PgMemoryDatabase } from "../persistence/database.js";
import {
  mapMessage,
  mapSession,
  mapTurn,
  type MessageRow,
  type SessionRow,
  type TurnRow,
} from "../persistence/rows.js";
import type {
  MemoryPrincipal,
  ConversationMessage,
  SessionRecord,
  TurnRecord,
} from "../persistence/types.js";
import { mapProfileFact, type ProfileFactRow } from "../profile/rows.js";
import type { ProfileFact } from "../profile/types.js";
import { MemoryReliabilityError, trustedOwner } from "./policy.js";

export interface UserMemoryExport {
  readonly format: "silverlife-memory-export-v1";
  readonly exportedAt: string;
  readonly userId: string;
  readonly sessions: readonly SessionRecord[];
  readonly turns: readonly TurnRecord[];
  readonly messages: readonly ConversationMessage[];
  readonly images?: readonly {
    id: string;
    sessionId: string;
    turnId: string;
    name: string;
    mimeType: string;
    dataUrl: string;
  }[];
  readonly profiles: readonly ProfileFact[];
  readonly suppressedKeys: readonly { category: string; key: string }[];
  readonly profileAudit: readonly {
    category: string;
    key: string;
    action: string;
    version: number;
    createdAt: string;
  }[];
  readonly note: string;
  readonly health?: { records: readonly Record<string, unknown>[] };
  readonly planning?: {
    results: readonly Record<string, unknown>[];
    tasks: readonly Record<string, unknown>[];
  };
  readonly reminders?: {
    jobs: readonly Record<string, unknown>[];
    notifications: readonly Record<string, unknown>[];
    devices: readonly Record<string, unknown>[];
    deliveries: readonly Record<string, unknown>[];
  };
  readonly agenda?: {
    events: readonly Record<string, unknown>[];
    notes: readonly Record<string, unknown>[];
    actions: readonly Record<string, unknown>[];
  };
}

interface SuppressionRow {
  category: string;
  fact_key: string;
}
interface AuditRow {
  category: string;
  fact_key: string;
  action: string;
  version: number;
  created_at: Date;
}

/**
 * Transaction-consistent self-service export, not a full DB backup.
 * Deliberately excludes internal M2 tool messages and raw DB credentials.
 * No clipping: when limits are exceeded it FAILS with a stable error.
 */
export class PgMemoryExporter {
  constructor(private readonly db: PgMemoryDatabase) {}

  async exportMyData(principal: MemoryPrincipal): Promise<UserMemoryExport> {
    const owner = trustedOwner(principal);
    return this.db.transaction(async (tx) => {
      // Must precede the first SELECT so the entire export sees one MVCC snapshot.
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const user = await tx.query("SELECT 1 FROM users WHERE id=$1", [owner]);
      if (user.rows.length !== 1) throw new MemoryReliabilityError("ACCOUNT_NOT_FOUND");
      const sessions = await tx.query<SessionRow>(
        "SELECT * FROM sessions WHERE user_id=$1 ORDER BY created_at,id LIMIT 501",
        [owner],
      );
      if (sessions.rows.length > 500) throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      const turns = await tx.query<TurnRow>(
        `SELECT t.* FROM conversation_turns t
        JOIN sessions s ON s.id=t.session_id AND s.user_id=$1
        ORDER BY t.created_at,t.id LIMIT 2001`,
        [owner],
      );
      if (turns.rows.length > 2000) throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      const messages = await tx.query<MessageRow>(
        `SELECT m.* FROM conversation_messages m
        JOIN sessions s ON s.id=m.session_id AND s.user_id=$1
        ORDER BY m.session_id,m.seq LIMIT 4001`,
        [owner],
      );
      if (messages.rows.length > 4000) throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      // Check binary size before materializing Base64 in the export response.
      const imageBytes = await tx.query<{ bytes: string }>(
        `SELECT COALESCE(SUM(octet_length(i.data)),0)::text AS bytes FROM conversation_images i
         JOIN sessions s ON s.id=i.session_id WHERE s.user_id=$1`,
        [owner],
      );
      if (Number(imageBytes.rows[0]!.bytes) > 16 * 1024 * 1024)
        throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      const imageRows = await tx.query<{
        id: string;
        session_id: string;
        turn_id: string;
        name: string;
        mime_type: string;
        data: Buffer;
      }>(
        `SELECT i.* FROM conversation_images i JOIN sessions s ON s.id=i.session_id
         WHERE s.user_id=$1 ORDER BY i.turn_id,i.position`,
        [owner],
      );
      const facts = await tx.query<ProfileFactRow>(
        "SELECT * FROM user_profile_facts WHERE user_id=$1 ORDER BY category,fact_key LIMIT 1001",
        [owner],
      );
      if (facts.rows.length > 1000) throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      const suppressed = await tx.query<SuppressionRow>(
        "SELECT category,fact_key FROM user_profile_suppressions WHERE user_id=$1 ORDER BY category,fact_key LIMIT 1001",
        [owner],
      );
      if (suppressed.rows.length > 1000)
        throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      const audit = await tx.query<AuditRow>(
        `SELECT category,fact_key,action,version,created_at
        FROM user_profile_audit WHERE user_id=$1 ORDER BY created_at,id LIMIT 5001`,
        [owner],
      );
      if (audit.rows.length > 5000) throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      const domain = await tx.query<{ name: string | null }>(
        "SELECT to_regclass('action_requests')::text AS name",
      );
      let agenda: UserMemoryExport["agenda"];
      if (domain.rows[0]?.name) {
        const events = await tx.query(
          "SELECT id,data,version,created_at,updated_at FROM agenda_events WHERE user_id=$1 ORDER BY id LIMIT 1001",
          [owner],
        );
        const notes = await tx.query(
          "SELECT id,data,version,created_at,updated_at FROM notes WHERE user_id=$1 ORDER BY id LIMIT 1001",
          [owner],
        );
        const actions = await tx.query(
          "SELECT id,session_id,tool_name,args,preview,before_data,version,status,result,expires_at,created_at FROM action_requests WHERE user_id=$1 ORDER BY id LIMIT 2001",
          [owner],
        );
        if (events.rows.length > 1000 || notes.rows.length > 1000 || actions.rows.length > 2000)
          throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
        agenda = { events: events.rows, notes: notes.rows, actions: actions.rows };
      }
      let reminders: UserMemoryExport["reminders"];
      const reminderTable = await tx.query<{ name: string | null }>(
        "SELECT to_regclass('reminder_jobs')::text AS name",
      );
      if (reminderTable.rows[0]?.name) {
        const jobs = await tx.query(
          "SELECT id,event_id,event_version,occurrence_date,due_at,expires_at,status,attempts,created_at FROM reminder_jobs WHERE user_id=$1 ORDER BY id LIMIT 10001",
          [owner],
        );
        const notifications = await tx.query(
          "SELECT id,job_id,event_id,event_version,occurrence_date,due_at,status,created_at,read_at FROM notifications WHERE user_id=$1 ORDER BY id LIMIT 10001",
          [owner],
        );
        const devices = await tx.query(
          "SELECT id,label,active,created_at,updated_at FROM push_subscriptions WHERE user_id=$1 ORDER BY id LIMIT 21",
          [owner],
        );
        const deliveries = await tx.query(
          "SELECT id,notification_id,subscription_id,status,attempts,last_code,accepted_at,clicked_at FROM notification_deliveries WHERE user_id=$1 ORDER BY id LIMIT 20001",
          [owner],
        );
        if (
          jobs.rows.length > 10000 ||
          notifications.rows.length > 10000 ||
          deliveries.rows.length > 20000 ||
          devices.rows.length > 20
        )
          throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
        reminders = {
          jobs: jobs.rows,
          notifications: notifications.rows,
          devices: devices.rows,
          deliveries: deliveries.rows,
        };
      }
      let planning: UserMemoryExport["planning"];
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('business_results')::text AS name",
          )
        ).rows[0]?.name
      ) {
        const results = await tx.query(
          "SELECT id,session_id,request_id,task_id,kind,data,created_at FROM business_results WHERE user_id=$1 ORDER BY created_at,id LIMIT 2001",
          [owner],
        );
        const tasks = await tx.query(
          "SELECT run_id,session_id,revision,paused,snapshot->>'workflowId' AS workflow_id,snapshot->>'status' AS status,snapshot->>'prompt' AS prompt,snapshot->'state' AS state,snapshot->'output' AS output,snapshot->'usage' AS usage FROM workflow_checkpoints WHERE user_id=$1 ORDER BY run_id LIMIT 501",
          [owner],
        );
        if (results.rows.length > 2000 || tasks.rows.length > 500)
          throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
        planning = { results: results.rows, tasks: tasks.rows };
        if (Buffer.byteLength(JSON.stringify(planning)) > 16_000_000)
          throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
      }
      let health: UserMemoryExport["health"];
      if (
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('health_records')::text AS name",
          )
        ).rows[0]?.name
      ) {
        const records = await tx.query(
          "SELECT id,data,version,created_at,updated_at FROM health_records WHERE user_id=$1 ORDER BY id LIMIT 10001",
          [owner],
        );
        if (
          records.rows.length > 10000 ||
          Buffer.byteLength(JSON.stringify(records.rows)) > 16_000_000
        )
          throw new MemoryReliabilityError("MEMORY_EXPORT_TOO_LARGE");
        health = { records: records.rows };
      }
      return {
        format: "silverlife-memory-export-v1" as const,
        exportedAt: new Date().toISOString(),
        userId: owner,
        ...(agenda ? { agenda } : {}),
        ...(reminders ? { reminders } : {}),
        ...(planning ? { planning } : {}),
        ...(health ? { health } : {}),
        sessions: sessions.rows.map(mapSession),
        turns: turns.rows.map(mapTurn),
        messages: messages.rows.map(mapMessage),
        ...(imageRows.rows.length
          ? {
              images: imageRows.rows.map((x) => ({
                id: x.id,
                sessionId: x.session_id,
                turnId: x.turn_id,
                name: x.name,
                mimeType: x.mime_type,
                dataUrl: `data:${x.mime_type};base64,${x.data.toString("base64")}`,
              })),
            }
          : {}),
        profiles: facts.rows.map(mapProfileFact),
        suppressedKeys: suppressed.rows.map((r) => ({ category: r.category, key: r.fact_key })),
        profileAudit: audit.rows.map((r) => ({
          category: r.category,
          key: r.fact_key,
          action: r.action,
          version: r.version,
          createdAt: r.created_at.toISOString(),
        })),
        note: "User-visible conversations and images, profiles, installed agenda, reminders, health records and planning results/task state. Not a full DB backup: M2 internal context, workflow prompt history, login tokens, push endpoints/keys and external copies are excluded. Health records and original conversations have separate deletion lifecycles.",
      };
    });
  }
}
