import type { PgMemoryDatabase } from "../memory/persistence/database.ts";
import { AgendaError, type AgendaContext, type AgendaResource } from "./agenda/types.ts";
import {
  PROFILE_CATEGORIES,
  assertProfileKey,
  type ProfileCategory,
} from "../memory/profile/types.ts";
import { mapProfileFact, type ProfileFactRow } from "../memory/profile/rows.ts";
export const PREFERENCE_LABELS: Record<ProfileCategory, string> = {
  food: "饮食偏好",
  communication: "交流偏好",
  lifestyle: "生活习惯",
  accessibility: "使用与出行需求",
  other: "其他偏好",
};
export interface PreferenceData {
  kind: "preference";
  title: string;
  category: ProfileCategory;
  key: string;
  text: string;
  expiresAt: string | null;
  dateExpression?: never;
}
export function hasPreferenceIntent(input: string): boolean {
  return (
    !/不要(?:保存|记住)|不(?:用|要)长期记|别(?:保存|记住)/u.test(input) &&
    /记住|记下来.*偏好|保存.*(?:偏好|习惯)|(?:修改|删除).*(?:偏好|习惯)|(?:偏好|习惯).*(?:改成|改为|修改|删除|忘记)|忘(?:记|掉).*(?:偏好|习惯)|以后.*(?:都|请|不要|不放)|今后.*(?:都|请|不要|不放)/u.test(
      input,
    )
  );
}
export async function preferenceResource(
  tx: Pick<PgMemoryDatabase, "query">,
  owner: string,
  id: unknown,
): Promise<AgendaResource> {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
    throw new AgendaError("INVALID_PROFILE_ID");
  const r = await tx.query<ProfileFactRow>(
    "SELECT * FROM user_profile_facts WHERE user_id=$1 AND id=$2",
    [owner, id],
  );
  if (!r.rows[0]) throw new AgendaError("AGENDA_NOT_FOUND", 404);
  const f = mapProfileFact(r.rows[0]);
  return {
    id: f.id,
    version: f.version,
    data: {
      kind: "preference",
      title: PREFERENCE_LABELS[f.category],
      category: f.category,
      key: f.key,
      text: f.text,
      expiresAt: f.expiresAt,
    },
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  };
}
export function normalizePreference(
  name: string,
  input: Record<string, unknown>,
  context: AgendaContext,
  before?: AgendaResource,
  evidence = true,
): { args: Record<string, unknown>; preview: PreferenceData } {
  const create = name === "createPreference",
    del = name === "deletePreference";
  const allowed = create
    ? ["category", "key", "text"]
    : del
      ? ["id", "expectedVersion"]
      : ["id", "expectedVersion", "text"];
  if (Object.keys(input).some((k) => !allowed.includes(k)))
    throw new AgendaError("INVALID_PREFERENCE_INPUT");
  if (evidence && !context.preferenceIntent && !hasPreferenceIntent(context.input))
    throw new AgendaError("PREFERENCE_INTENT_REQUIRED", 403);
  if (!create && (!before || before.version !== input.expectedVersion))
    throw new AgendaError("PROFILE_VERSION_CONFLICT", 409);
  const raw = { ...(before?.data ?? {}), ...input } as Record<string, unknown>;
  const category = raw.category as ProfileCategory,
    key = raw.key as string;
  if (!PROFILE_CATEGORIES.includes(category)) throw new AgendaError("INVALID_PROFILE_CATEGORY");
  try {
    assertProfileKey({ category, key });
  } catch {
    throw new AgendaError("INVALID_PROFILE_KEY");
  }
  const text = del ? (before!.data as PreferenceData).text : raw.text;
  if (typeof text !== "string" || !text.trim() || text.length > 2048 || text.includes("\0"))
    throw new AgendaError("INVALID_PROFILE_TEXT");
  if (evidence && !del && !context.input.includes(text.trim()))
    throw new AgendaError("PREFERENCE_EVIDENCE_REQUIRED");
  return {
    args: create
      ? { category, key, text: text.trim() }
      : {
          id: input.id,
          expectedVersion: input.expectedVersion,
          ...(!del ? { text: text.trim() } : {}),
        },
    preview: {
      kind: "preference",
      title: PREFERENCE_LABELS[category],
      category,
      key,
      text: text.trim(),
      expiresAt: before ? (before.data as PreferenceData).expiresAt : null,
    },
  };
}
