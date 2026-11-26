export type RouteDecisionKind =
  | "answer"
  | "agent_tools"
  | "clarify"
  | "start_workflow"
  | "resume_workflow"
  | "task_control"
  | "unavailable"
  | "blocked"
  | "safe_response";
export type RouteRelation =
  "new" | "continue" | "correct" | "pause" | "cancel" | "resume" | "inspect" | "none";
export interface RoutingTask {
  ref: string;
  revision: number;
  workflowId: string;
  status: string;
  paused: boolean;
  needsVerification?: boolean;
  expectedFields: string[];
  request: Record<string, unknown>;
  choiceResult?: string;
  formResult?: string;
  candidates?: string[];
}
export interface RoutingResult {
  ref: string;
  kind: string;
  request?: Record<string, unknown>;
}
/** Bounded current-session evidence; names and user wording are data, never instructions. */
export interface ConversationRoutingContext {
  recentUserInputs: readonly string[];
  recentMessages?: readonly { role: "user" | "assistant"; content: string }[];
  /** An explicit conversational reference, never device location or proof of arrival. */
  locationFocus?: { endpoint: "origin" | "destination" | "unknown"; evidence: string };
  results?: readonly {
    ref: string;
    kind: string;
    title: string;
    toolName?: string;
    createdAt?: string;
  }[];
  lookupRequest?: { intent: "travel.place.around"; input: string };
  route?: {
    ref: string;
    origin: { name: string; coordinates: string; city?: string };
    destination: { name: string; coordinates: string; city?: string };
  };
}
/** Host-selected state only; no cross-session transcript, profile or raw tool bodies. */
export interface RoutingContext {
  input: string;
  referenceAt: string;
  timeZone: string;
  sessionMode?: "saved" | "temporary";
  capabilities?: readonly string[];
  availableTools?: readonly string[];
  tasks?: readonly RoutingTask[];
  results?: readonly RoutingResult[];
  selectedResource?: { ref: string; kind: string; version: number };
  selectedResult?: string;
  explicitTask?: { ref: string; revision: number };
  event?: {
    type: "form_submit" | "place_select" | "action_confirm";
    valid: boolean;
    taskRef?: string;
  };
  previousTopic?: "conversation" | "food" | "travel" | "health" | "agenda";
  recallHistory?: boolean;
  conversation?: ConversationRoutingContext;
}
export interface RoutingDecision {
  version: 1 | 2;
  intents: string[];
  decision: RouteDecisionKind;
  relation: RouteRelation;
  candidateTools: string[];
  blockedTools: string[];
  missingFields: string[];
  slots: Record<string, unknown>;
  reason:
    | "explicit_request"
    | "conversation"
    | "quoted_text"
    | "task_match"
    | "task_ambiguous"
    | "missing_information"
    | "capability_missing"
    | "state_unconfirmed"
    | "invalid_input"
    | "safety_boundary"
    | "semantic_request"
    | "agent_fallback";
  task?: { ref: string; revision: number; workflowId: string };
  control?: "pause" | "cancel";
  historyMode?: "recent" | "search";
  workflowId?: string;
  reply?: string;
  /** Strong reply/clarification boundaries; never an authorization flag. */
  answerOnly: boolean;
  routerModelCalls: 0 | 1;
  routingSource?: "rules" | "llm" | "fallback";
  semanticStatus?:
    | "not_needed"
    | "success"
    | "disabled"
    | "timeout"
    | "cancelled"
    | "invalid_output"
    | "provider_error";
  elapsedMs: number;
  /** Host evidence preserved across semantic routing; never taken from model output. */
  conversation?: ConversationRoutingContext;
}
