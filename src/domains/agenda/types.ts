export class AgendaError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
  ) {
    super(code);
  }
}
export interface AgendaContext {
  sessionId: string;
  requestId: string;
  /** Trusted component request ID; retains message binding while deduplicating one click. */
  actionAttemptId?: string;
  /** Set by an authenticated component action, never a model argument. */
  preferenceIntent?: boolean;
  input: string;
  referenceAt: string;
  timeZone: string;
}
export interface EventData {
  title: string;
  dateExpression: string;
  time?: string;
  endDateExpression?: string;
  endTime?: string;
  timeZone: string;
  location: string;
  description: string;
  precision: "date" | "time";
  startAt?: string;
  endAt?: string;
  reminderMinutesBefore?: number;
  repeatFrequency?: "daily" | "weekly";
  repeatUntil?: string;
  excludedDates?: string[];
}
export interface NoteData {
  title: string;
  content: string;
  kind: "memo" | "diary";
  dateExpression?: string;
}
export type AgendaData =
  | EventData
  | NoteData
  | import("../health/types.ts").HealthData
  | import("../preferences.ts").PreferenceData;
export interface AgendaResource {
  id: string;
  version: number;
  data: AgendaData;
  createdAt: string;
  updatedAt: string;
}
export type AgendaActionName =
  | "createCalendarEvent"
  | "updateCalendarEvent"
  | "deleteCalendarEvent"
  | "createNote"
  | "updateNote"
  | "deleteNote"
  | "createHealthRecord"
  | "updateHealthRecord"
  | "deleteHealthRecord"
  | "createPreference"
  | "updatePreference"
  | "deletePreference";
// Health writes use the same durable confirmation ledger as calendar and notes.
export interface AgendaAction {
  id: string;
  sessionId: string | null;
  requestId: string;
  toolName: AgendaActionName;
  version: number;
  status: "pending" | "completed" | "cancelled" | "expired" | "conflict";
  args: Record<string, unknown>;
  preview: AgendaData;
  before?: AgendaData;
  result?: { resourceId: string; deleted?: boolean };
  expiresAt: string;
  createdAt: string;
}
export const AGENDA_WRITES: readonly AgendaActionName[] = [
  "createCalendarEvent",
  "updateCalendarEvent",
  "deleteCalendarEvent",
  "createNote",
  "updateNote",
  "deleteNote",
  "createHealthRecord",
  "updateHealthRecord",
  "deleteHealthRecord",
  "createPreference",
  "updatePreference",
  "deletePreference",
];
export const AGENDA_READS = [
  "getAgendaAction",
  "listCalendarEvents",
  "getCalendarEvent",
  "searchNotes",
  "getNote",
  "getHolidayCalendar",
] as const;
