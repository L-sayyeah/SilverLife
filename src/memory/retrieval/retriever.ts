import type { PgMemoryDatabase } from "../persistence/database.js";
import { assertIdentity, type MemoryPrincipal } from "../persistence/types.js";
import type { PgUserProfileStore } from "../profile/store.js";
import type { ProfileFact } from "../profile/types.js";
import {
  keywordMatches,
  literalIlikePattern,
  tokenizeMemoryQuery,
  MemoryRetrievalError,
  type HistoryMemoryHit,
  type HistorySearchOptions,
  type MemorySearchOptions,
  type MemorySearchResult,
  type ProfileMemoryHit,
} from "./types.js";

interface HistoryRow {
  id: string;
  session_id: string;
  turn_id: string;
  session_title: string;
  content: string;
  created_at: Date;
}
const CANDIDATE_LIMIT = 200;

function ownerId(p: MemoryPrincipal): string {
  const owner = p.userId;
  assertIdentity(owner, "USER_ID");
  return owner;
}
function validLimit(value: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > max)
    throw new MemoryRetrievalError("INVALID_MEMORY_LIMIT");
  return value;
}
function rankHistory(row: HistoryRow, terms: readonly string[], now: number): HistoryMemoryHit {
  const matched = keywordMatches(row.content, terms);
  // Recency is only a tie-breaker for matching terms, never a claim of truth.
  const ageDays = Math.max(0, (now - row.created_at.getTime()) / 86_400_000);
  return {
    kind: "conversation",
    messageId: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    sessionTitle: row.session_title,
    content: row.content,
    createdAt: row.created_at.toISOString(),
    matchedTerms: matched,
    score: matched.length * 100 + Math.exp(-ageDays / 90),
  };
}
function rankProfile(fact: ProfileFact, terms: readonly string[]): ProfileMemoryHit {
  const matched = keywordMatches(`${fact.category} ${fact.key} ${fact.text}`, terms);
  return {
    kind: "profile",
    fact,
    matchedTerms: matched,
    score: matched.length * 100 + (fact.category === "communication" ? 2 : 0),
  };
}
function newestFirst(a: HistoryMemoryHit, b: HistoryMemoryHit): number {
  return (
    b.score - a.score ||
    b.createdAt.localeCompare(a.createdAt) ||
    a.messageId.localeCompare(b.messageId)
  );
}

/**
 * M4 lexical-only retrieval; no embedding API and no auto-extraction.
 * Database never returns other users' data: all queries join sessions on owner.
 */
export class PgCrossSessionMemoryRetriever {
  constructor(
    private readonly db: PgMemoryDatabase,
    private readonly profiles: PgUserProfileStore,
  ) {}

  private async profileCandidates(p: MemoryPrincipal) {
    const list: ProfileFact[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await this.profiles.list(p, { limit: 100, ...(cursor ? { cursor } : {}) });
      list.push(...page.items);
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
    }
    return { list, truncated: cursor !== undefined };
  }

  /** Call only after the trusted application establishes explicit history recall intent. */
  async search(
    p: MemoryPrincipal,
    query: string,
    options: MemorySearchOptions = {},
  ): Promise<MemorySearchResult> {
    const owner = ownerId(p);
    const terms = tokenizeMemoryQuery(query);
    const maxProfiles = validLimit(options.maxProfiles ?? 8, 30);
    const maxHistory = validLimit(options.maxHistory ?? 5, 20);
    const excludeSessionId = options.excludeSessionId;
    if (excludeSessionId !== undefined) assertIdentity(excludeSessionId, "SESSION_ID");

    // Capture identity/options before awaits; all pages must use the same owner.
    const candidates =
      maxProfiles > 0
        ? await this.profileCandidates({ userId: owner })
        : { list: [], truncated: false };
    const profileHits = candidates.list
      .map((f) => rankProfile(f, terms))
      .filter((h) => h.matchedTerms.length > 0 || h.fact.category === "communication")
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.fact.category.localeCompare(b.fact.category) ||
          a.fact.key.localeCompare(b.fact.key),
      );
    const hits =
      terms.length === 0 || maxHistory === 0
        ? []
        : await this.searchHistory(owner, terms, excludeSessionId);
    return {
      query,
      terms,
      profiles: profileHits.slice(0, maxProfiles),
      history: hits.slice(0, maxHistory),
      historyExaminedLimit: CANDIDATE_LIMIT,
      profilesTruncated: candidates.truncated || profileHits.length > maxProfiles,
      historyTruncated: hits.length > maxHistory,
    };
  }

  private async searchHistory(
    owner: string,
    terms: readonly string[],
    excludeSessionId: string | undefined,
  ): Promise<HistoryMemoryHit[]> {
    const patterns = terms.map(literalIlikePattern);
    // Only user messages from completed turns. No assistant, tools, failed or pending turns.
    // Search and owner checks are performed by PostgreSQL, not client-side filtering.
    const rows = await this.db.query<HistoryRow>(
      `
      SELECT m.id, m.session_id, m.turn_id, m.content, m.created_at,
             s.title AS session_title
      FROM conversation_messages m
      JOIN sessions s ON s.id=m.session_id AND s.user_id=$1
      JOIN conversation_turns t ON t.id=m.turn_id AND t.session_id=m.session_id
      WHERE t.status='completed' AND m.role='user' AND m.source='user'
        AND ($2::text IS NULL OR m.session_id<>$2::text)
        AND normalize(m.content, NFKC) ILIKE ANY($3::text[])
      ORDER BY (
        SELECT count(*) FROM unnest($3::text[]) AS pattern(term)
        WHERE normalize(m.content, NFKC) ILIKE pattern.term
      ) DESC, m.created_at DESC, m.id DESC
      LIMIT $4
    `,
      [owner, excludeSessionId ?? null, patterns, CANDIDATE_LIMIT],
    );
    const now = Date.now();
    return rows.rows.map((row) => rankHistory(row, terms, now)).sort(newestFirst);
  }

  /**
   * Browse recent user statements without a keyword, ONLY for an explicit
   * "what did I say before" feature. Do not inject automatically into prompts.
   */
  async listRecentUserHistory(
    p: MemoryPrincipal,
    options: HistorySearchOptions = {},
  ): Promise<readonly HistoryMemoryHit[]> {
    const owner = ownerId(p);
    const limit = validLimit(options.limit ?? 10, 30);
    const excludeSessionId = options.excludeSessionId;
    if (excludeSessionId !== undefined) assertIdentity(excludeSessionId, "SESSION_ID");
    if (limit === 0) return [];
    const rows = await this.db.query<HistoryRow>(
      `
      SELECT m.id,m.session_id,m.turn_id,m.content,m.created_at,s.title AS session_title
      FROM conversation_messages m
      JOIN sessions s ON s.id=m.session_id AND s.user_id=$1
      JOIN conversation_turns t ON t.id=m.turn_id AND t.session_id=m.session_id
      WHERE t.status='completed' AND m.role='user' AND m.source='user'
        AND ($2::text IS NULL OR m.session_id<>$2::text)
      ORDER BY m.created_at DESC,m.id DESC LIMIT $3
    `,
      [owner, excludeSessionId ?? null, limit],
    );
    const now = Date.now();
    return rows.rows.map((row) => rankHistory(row, [], now));
  }
}
