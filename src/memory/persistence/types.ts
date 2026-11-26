export interface MemoryPrincipal {
  /** Populated by an authenticated application boundary, never by an LLM. */
  readonly userId: string;
}

export type SessionStatus = "active" | "archived";
export type TurnStatus = "pending" | "completed" | "failed" | "cancelled" | "interrupted";
export type TurnSource = "agent" | "workflow" | "session";

export interface SessionRecord {
  readonly id: string;
  readonly userId: string;
  readonly title: string;
  readonly status: SessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface TurnRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly source: TurnSource;
  readonly status: TurnStatus;
  readonly input: string;
  readonly output: string | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface ConversationMessage {
  readonly images?: import("../../agent/images.ts").UserImage[];
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly seq: number;
  readonly role: "user" | "assistant";
  readonly source: "user" | TurnSource;
  readonly content: string;
  readonly createdAt: string;
}
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
export interface StartTurnInput {
  readonly images?: import("../../agent/images.ts").ImageUpload[];
  readonly requestId: string;
  readonly input: string;
  readonly source?: TurnSource;
}
export interface FinishTurnInput {
  readonly requestId: string;
  readonly status: "completed" | "failed" | "cancelled";
  /** A user-visible assistant reply; omitted when no reply was produced. */
  readonly output?: string;
  readonly errorCode?: string;
}
export class MemoryAccessError extends Error {
  constructor() {
    super("SESSION_NOT_FOUND_OR_FORBIDDEN");
    this.name = "MemoryAccessError";
  }
}
export class MemoryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryConflictError";
  }
}
export function assertIdentity(value: string, label: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) {
    throw new Error(`INVALID_${label}`);
  }
}
export function assertText(value: string, label: string, max: number): void {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`INVALID_${label}`);
  }
}
