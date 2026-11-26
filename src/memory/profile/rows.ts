import type { ProfileFact, ProfileAuditEvent, ProfileCategory, ProfileSource } from "./types.js";

export interface ProfileFactRow {
  id: string;
  user_id: string;
  category: string;
  fact_key: string;
  value_json: { text: string };
  version: number;
  source_kind: string;
  source_session_id: string | null;
  source_message_id: string | null;
  expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
export interface ProfileAuditRow {
  id: string;
  category: string;
  fact_key: string;
  action: "created" | "updated" | "forgotten";
  version: number;
  created_at: Date;
}
export function mapProfileFact(row: ProfileFactRow): ProfileFact {
  const source: ProfileSource =
    row.source_kind === "user_message"
      ? {
          kind: "user_message",
          sessionId: row.source_session_id!,
          messageId: row.source_message_id!,
        }
      : { kind: "user_direct" };
  return {
    id: row.id,
    userId: row.user_id,
    category: row.category as ProfileCategory,
    key: row.fact_key,
    text: row.value_json.text,
    version: row.version,
    source,
    expiresAt: row.expires_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
export function mapProfileAudit(row: ProfileAuditRow): ProfileAuditEvent {
  return {
    id: row.id,
    category: row.category as ProfileCategory,
    key: row.fact_key,
    action: row.action,
    version: row.version,
    createdAt: row.created_at.toISOString(),
  };
}
