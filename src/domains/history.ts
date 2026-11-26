import type { PgMemoryDatabase } from "../memory/persistence/database.ts";
export interface HistoryReference {
  sessionId: string;
  messageId: string;
  createdAt: string;
}
export interface HistorySources {
  kind: "history_sources";
  title: string;
  references: HistoryReference[];
  truncated: boolean;
  missing: string[];
}
/** Results keep references only; snippets are owner-checked and loaded on explicit expansion. */
export async function readHistorySources(
  db: PgMemoryDatabase,
  owner: string,
  refs: readonly HistoryReference[],
): Promise<
  Array<
    HistoryReference & { missing: boolean; title?: string; content?: string; truncated?: boolean }
  >
> {
  if (refs.length > 4) throw new Error("HISTORY_REFERENCE_LIMIT");
  const result = await db.query<{ id: string; session_id: string; content: string; title: string }>(
    `SELECT m.id,m.session_id,m.content,s.title FROM conversation_messages m JOIN sessions s ON s.id=m.session_id AND s.user_id=$1 JOIN conversation_turns t ON t.id=m.turn_id AND t.session_id=m.session_id WHERE m.id=ANY($2::text[]) AND m.role='user' AND m.source='user' AND t.status='completed'`,
    [owner, refs.map((r) => r.messageId)],
  );
  return refs.map((ref) => {
    const r = result.rows.find((r) => r.id === ref.messageId && r.session_id === ref.sessionId);
    return {
      ...ref,
      ...(r
        ? {
            missing: false,
            title: r.title,
            content: r.content.slice(0, 600),
            truncated: r.content.length > 600,
          }
        : { missing: true }),
    };
  });
}
