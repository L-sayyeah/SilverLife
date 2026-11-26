import type { PoolClient } from "pg";
import type { PgMemoryDatabase } from "./database.ts";
import type { DecodedImage } from "../image-input.ts";
import type { UserImage } from "../../agent/images.ts";
import { MemoryConflictError } from "./types.ts";

/** Additive attachment storage; existing M1–M4 schema versions stay compatible. */
export async function migrateChatImages(db: PgMemoryDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(717451, 1)");
    await tx.query(`CREATE TABLE IF NOT EXISTS conversation_images (
      id uuid PRIMARY KEY,
      session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id text NOT NULL,
      position smallint NOT NULL CHECK (position BETWEEN 0 AND 2),
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
      mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg','image/png')),
      sha256 text NOT NULL,
      data bytea NOT NULL CHECK (octet_length(data) BETWEEN 1 AND 1572864),
      UNIQUE (turn_id,position),
      FOREIGN KEY (session_id,turn_id) REFERENCES conversation_turns(session_id,id) ON DELETE CASCADE
    )`);
    await tx.query(
      "CREATE INDEX IF NOT EXISTS ix_conversation_images_session ON conversation_images(session_id,turn_id)",
    );
  });
}

export async function saveTurnImages(
  tx: PoolClient,
  sessionId: string,
  turnId: string,
  images: DecodedImage[],
): Promise<void> {
  for (const [position, { image, data, sha256 }] of images.entries()) {
    const saved = await tx.query(
      `INSERT INTO conversation_images
      (id,session_id,turn_id,position,name,mime_type,sha256,data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (id) DO NOTHING RETURNING id`,
      [image.id, sessionId, turnId, position, image.name, image.mimeType, sha256, data],
    );
    if (saved.rowCount !== 1) throw new MemoryConflictError("IMAGE_ID_CONFLICT");
  }
}

export async function assertTurnImages(
  tx: PoolClient,
  turnId: string,
  images: DecodedImage[],
): Promise<void> {
  const old = await tx.query<{ id: string; name: string; sha256: string }>(
    "SELECT id,name,sha256 FROM conversation_images WHERE turn_id=$1 ORDER BY position",
    [turnId],
  );
  if (
    old.rows.length !== images.length ||
    old.rows.some(
      (x, i) =>
        x.id !== images[i]!.image.id ||
        x.name !== images[i]!.image.name ||
        x.sha256 !== images[i]!.sha256,
    )
  )
    throw new MemoryConflictError("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT");
}

/** Used by M1 display/fallback history. Binary content never enters the snapshot. */
export const messageImagesSql = `(CASE WHEN m.role='user' THEN
  (SELECT jsonb_agg(jsonb_build_object('id',i.id,'name',i.name,'mimeType',i.mime_type) ORDER BY i.position)
   FROM conversation_images i WHERE i.turn_id=m.turn_id AND i.session_id=m.session_id)
  ELSE NULL END) AS images`;

export interface StoredImage {
  image: UserImage;
  data: Buffer;
}
