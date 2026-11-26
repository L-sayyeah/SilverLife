import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { PgMemoryDatabase } from "../persistence/database.js";
import { assertIdentity, type MemoryPrincipal, type Page } from "../persistence/types.js";
import { jsonClone } from "../json.ts";
import {
  assertProfileKey,
  ProfileConflictError,
  ProfileValidationError,
  validateProfileInput,
  type ProfileFact,
  type ProfileFactKey,
  type PutProfileFact,
  type ProfileAuditEvent,
  type ProfileCategory,
  type ProfileSource,
} from "./types.js";
import {
  mapProfileFact,
  mapProfileAudit,
  type ProfileFactRow,
  type ProfileAuditRow,
} from "./rows.js";

function checkPrincipal(principal: MemoryPrincipal): string {
  assertIdentity(principal.userId, "USER_ID");
  return principal.userId;
}
function makeCursor(row: ProfileFact): string {
  return Buffer.from(JSON.stringify([row.category, row.key])).toString("base64url");
}
function parseCursor(value: string): [ProfileCategory, string] {
  try {
    if (value.length > 512) throw new Error();
    const data: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      !Array.isArray(data) ||
      data.length !== 2 ||
      typeof data[0] !== "string" ||
      typeof data[1] !== "string"
    )
      throw new Error();
    assertProfileKey({ category: data[0] as ProfileCategory, key: data[1] });
    return [data[0] as ProfileCategory, data[1]];
  } catch {
    throw new ProfileValidationError("INVALID_PROFILE_CURSOR");
  }
}

export class PgUserProfileStore {
  constructor(private readonly db: PgMemoryDatabase) {}

  /** Serializing writes per owner also makes create/update/forget races deterministic. */
  private async lockOwner(tx: PoolClient, owner: string): Promise<void> {
    const found = await tx.query<{ id: string }>("SELECT id FROM users WHERE id=$1 FOR UPDATE", [
      owner,
    ]);
    if (!found.rows[0]) throw new ProfileValidationError("USER_NOT_REGISTERED");
  }

  private async verifySource(tx: PoolClient, owner: string, source: ProfileSource): Promise<void> {
    if (source.kind === "user_direct") return;
    const found = await tx.query<{ id: string }>(
      `
      SELECT cm.id FROM conversation_messages cm
      JOIN sessions s ON s.id=cm.session_id
      WHERE cm.id=$1 AND cm.session_id=$2 AND cm.role='user' AND s.user_id=$3
    `,
      [source.messageId, source.sessionId, owner],
    );
    if (!found.rows[0]) throw new ProfileValidationError("PROFILE_SOURCE_NOT_FOUND_OR_FORBIDDEN");
  }

  /**
   * User-approved upsert. `expectedVersion=0` is create-only, otherwise CAS update.
   * NEVER expose this method to an LLM-generated tool call without an explicit user confirmation gate.
   */
  async put(
    p: MemoryPrincipal,
    untrusted: PutProfileFact,
    transaction?: PoolClient,
  ): Promise<ProfileFact> {
    const owner = checkPrincipal(p);
    const input = validateProfileInput(untrusted);
    const write = async (tx: PoolClient) => {
      await this.lockOwner(tx, owner);
      await this.verifySource(tx, owner, input.source);
      const existing = await tx.query<ProfileFactRow>(
        `
        SELECT * FROM user_profile_facts WHERE user_id=$1 AND category=$2 AND fact_key=$3
      `,
        [owner, input.category, input.key],
      );
      const current = existing.rows[0];
      if ((current?.version ?? 0) !== input.expectedVersion) throw new ProfileConflictError();
      if (current && current.version >= 2_147_483_647)
        throw new ProfileValidationError("PROFILE_VERSION_EXHAUSTED");

      const sourceSession = input.source.kind === "user_message" ? input.source.sessionId : null;
      const sourceMessage = input.source.kind === "user_message" ? input.source.messageId : null;
      let result;
      let action: "created" | "updated";
      if (current) {
        action = "updated";
        result = await tx.query<ProfileFactRow>(
          `
          UPDATE user_profile_facts SET
            value_json=$4::jsonb, source_kind=$5, source_session_id=$6, source_message_id=$7,
            expires_at=$8::timestamptz, version=version+1, updated_at=now()
          WHERE user_id=$1 AND category=$2 AND fact_key=$3 AND version=$9
          RETURNING *
        `,
          [
            owner,
            input.category,
            input.key,
            JSON.stringify({ text: input.text }),
            input.source.kind,
            sourceSession,
            sourceMessage,
            input.expiresAt,
            input.expectedVersion,
          ],
        );
      } else {
        action = "created";
        // Retain a key's revision across physical deletion/source cascades (avoid stale-write ABA).
        const history = await tx.query<{ version: number }>(
          `SELECT COALESCE(MAX(version),0) AS version
          FROM user_profile_audit WHERE user_id=$1 AND category=$2 AND fact_key=$3`,
          [owner, input.category, input.key],
        );
        const nextVersion = Number(history.rows[0]?.version ?? 0) + 1;
        if (!Number.isSafeInteger(nextVersion) || nextVersion < 1 || nextVersion > 2_147_483_647)
          throw new ProfileValidationError("PROFILE_VERSION_EXHAUSTED");
        result = await tx.query<ProfileFactRow>(
          `
          INSERT INTO user_profile_facts
            (id,user_id,category,fact_key,value_json,version,source_kind,source_session_id,source_message_id,expires_at)
          VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10::timestamptz)
          RETURNING *
        `,
          [
            randomUUID(),
            owner,
            input.category,
            input.key,
            JSON.stringify({ text: input.text }),
            nextVersion,
            input.source.kind,
            sourceSession,
            sourceMessage,
            input.expiresAt,
          ],
        );
      }
      const saved = result.rows[0];
      if (!saved) throw new Error("PROFILE_WRITE_UNCONFIRMED");
      await tx.query(
        `DELETE FROM user_profile_suppressions
        WHERE user_id=$1 AND category=$2 AND fact_key=$3`,
        [owner, input.category, input.key],
      );
      await tx.query(
        `INSERT INTO user_profile_audit(id,user_id,category,fact_key,action,version)
        VALUES($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), owner, input.category, input.key, action, saved.version],
      );
      return mapProfileFact(saved);
    };
    return transaction ? write(transaction) : this.db.transaction(write);
  }

  /** Fetch by owner only. Includes expired facts so that UI can inspect/modify them. */
  async get(p: MemoryPrincipal, k: ProfileFactKey): Promise<ProfileFact | undefined> {
    const owner = checkPrincipal(p);
    assertProfileKey(k);
    const r = await this.db.query<ProfileFactRow>(
      `
      SELECT * FROM user_profile_facts WHERE user_id=$1 AND category=$2 AND fact_key=$3
    `,
      [owner, k.category, k.key],
    );
    return r.rows[0] ? mapProfileFact(r.rows[0]) : undefined;
  }

  async list(
    p: MemoryPrincipal,
    options: {
      limit?: number;
      cursor?: string;
      includeExpired?: boolean;
    } = {},
  ): Promise<Page<ProfileFact>> {
    const owner = checkPrincipal(p);
    const limit = options.limit ?? 25;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new ProfileValidationError("INVALID_PROFILE_PAGE_LIMIT");
    const cursor = options.cursor ? parseCursor(options.cursor) : undefined;
    const r = await this.db.query<ProfileFactRow>(
      `
      SELECT * FROM user_profile_facts
      WHERE user_id=$1
      AND ($2::boolean OR expires_at IS NULL OR expires_at>now())
      AND ($3::text IS NULL OR (category,fact_key)>($3::text,$4::text))
      ORDER BY category,fact_key LIMIT $5
    `,
      [owner, options.includeExpired ?? false, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1],
    );
    const items = r.rows.slice(0, limit).map(mapProfileFact);
    return {
      items,
      nextCursor:
        r.rows.length > limit && items.length > 0 ? makeCursor(items[items.length - 1]!) : null,
    };
  }

  /**
   * Physical deletion of fact text; suppression blocks future background extraction from resurrecting it.
   * An explicit fresh user `put(expectedVersion:0)` can re-enable the key.
   */
  async forget(
    p: MemoryPrincipal,
    k: ProfileFactKey,
    expectedVersion: number,
    transaction?: PoolClient,
  ): Promise<boolean> {
    const owner = checkPrincipal(p);
    assertProfileKey(k);
    k = jsonClone(k);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
      throw new ProfileValidationError("INVALID_PROFILE_VERSION");
    const write = async (tx: PoolClient) => {
      await this.lockOwner(tx, owner);
      const current = await tx.query<ProfileFactRow>(
        `
        SELECT * FROM user_profile_facts WHERE user_id=$1 AND category=$2 AND fact_key=$3
      `,
        [owner, k.category, k.key],
      );
      const row = current.rows[0];
      if (!row && expectedVersion !== 0) throw new ProfileConflictError();
      if (row && row.version !== expectedVersion) throw new ProfileConflictError();
      if (row) {
        await tx.query(
          `DELETE FROM user_profile_facts
          WHERE user_id=$1 AND category=$2 AND fact_key=$3`,
          [owner, k.category, k.key],
        );
      }
      await tx.query(
        `INSERT INTO user_profile_suppressions(user_id,category,fact_key)
        VALUES($1,$2,$3) ON CONFLICT(user_id,category,fact_key) DO NOTHING`,
        [owner, k.category, k.key],
      );
      if (row)
        await tx.query(
          `INSERT INTO user_profile_audit(id,user_id,category,fact_key,action,version)
        VALUES($1,$2,$3,$4,'forgotten',$5)`,
          [randomUUID(), owner, k.category, k.key, row.version],
        );
      if (
        row &&
        (
          await tx.query<{ name: string | null }>(
            "SELECT to_regclass('action_requests')::text AS name",
          )
        ).rows[0]?.name
      )
        await tx.query(
          "UPDATE action_requests SET args='{}',preview='{}',before_data=NULL,result=CASE WHEN result IS NULL THEN NULL ELSE result || '{\"deleted\":true}'::jsonb END,status=CASE WHEN status='pending' THEN 'cancelled' ELSE status END,updated_at=now() WHERE user_id=$1 AND (result->>'resourceId'=$2 OR args->>'id'=$2 OR (tool_name='createPreference' AND args->>'category'=$3 AND args->>'key'=$4))",
          [owner, row.id, k.category, k.key],
        );
      return Boolean(row);
    };
    return transaction ? write(transaction) : this.db.transaction(write);
  }

  /** Model suggestion pipelines must check this before proposing auto-saved facts. */
  async isSuppressed(p: MemoryPrincipal, k: ProfileFactKey): Promise<boolean> {
    const owner = checkPrincipal(p);
    assertProfileKey(k);
    const r = await this.db.query<{ exists: boolean }>(
      `
      SELECT EXISTS(SELECT 1 FROM user_profile_suppressions
        WHERE user_id=$1 AND category=$2 AND fact_key=$3) AS "exists"
    `,
      [owner, k.category, k.key],
    );
    return r.rows[0]?.exists ?? false;
  }

  /** Metadata only; does not keep deleted values or sensitive snippets. */
  async listAudit(p: MemoryPrincipal, limit = 50): Promise<readonly ProfileAuditEvent[]> {
    const owner = checkPrincipal(p);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new ProfileValidationError("INVALID_PROFILE_AUDIT_LIMIT");
    const r = await this.db.query<ProfileAuditRow>(
      `
      SELECT id,category,fact_key,action,version,created_at
      FROM user_profile_audit WHERE user_id=$1
      ORDER BY created_at DESC,id DESC LIMIT $2
    `,
      [owner, limit],
    );
    return r.rows.map(mapProfileAudit);
  }
}
