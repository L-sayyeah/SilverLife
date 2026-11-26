import type {
  ConversationMessage,
  SessionRecord,
  SessionStatus,
  TurnRecord,
  TurnSource,
  TurnStatus,
} from "./types.js";

export interface SessionRow {
  id: string;
  user_id: string;
  title: string;
  status: SessionStatus;
  created_at: Date | string;
  updated_at: Date | string;
}
export interface TurnRow {
  id: string;
  session_id: string;
  request_id: string;
  source: TurnSource;
  status: TurnStatus;
  input: string;
  output: string | null;
  error_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
}
export interface MessageRow {
  images?: import("../../agent/images.ts").UserImage[] | null;
  id: string;
  session_id: string;
  turn_id: string;
  seq: string | number;
  role: "user" | "assistant";
  source: "user" | TurnSource;
  content: string;
  created_at: Date | string;
}
export function iso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("INVALID_DATABASE_TIMESTAMP");
  return date.toISOString();
}
export function safeSeq(seq: string | number): number {
  const n = Number(seq);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("MESSAGE_SEQ_OUT_OF_RANGE");
  return n;
}
export function mapSession(r: SessionRow): SessionRecord {
  return {
    id: r.id,
    userId: r.user_id,
    title: r.title,
    status: r.status,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}
export function mapTurn(r: TurnRow): TurnRecord {
  return {
    id: r.id,
    sessionId: r.session_id,
    requestId: r.request_id,
    source: r.source,
    status: r.status,
    input: r.input,
    output: r.output,
    errorCode: r.error_code,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}
export function mapMessage(r: MessageRow): ConversationMessage {
  return {
    ...(r.images?.length ? { images: r.images } : {}),
    id: r.id,
    sessionId: r.session_id,
    turnId: r.turn_id,
    seq: safeSeq(r.seq),
    role: r.role,
    source: r.source,
    content: r.content,
    createdAt: iso(r.created_at),
  };
}
