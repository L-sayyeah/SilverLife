import { createHash } from "node:crypto";

const eventTypes = new Set([
  "routing_decided",
  "tools_exposed",
  "state_changed",
  "run_started",
  "model_requested",
  "model_responded",
  "tool_started",
  "tool_finished",
  "tool_result_omitted",
  "run_finished",
  "run_failed",
  "context_built",
  "context_compacted",
  "compaction_failed",
  "tool_write_state",
  "policy_checked",
  "tool_approval_resolved",
  "session_agent_started",
  "session_agent_finished",
  "workflow_handoff",
  "session_error",
  "workflow_step_started",
  "workflow_step_finished",
  "workflow_tool_started",
  "workflow_tool_finished",
  "workflow_policy",
  "workflow_llm_started",
  "workflow_llm_finished",
  "workflow_llm_failed",
  "workflow_note",
  "workflow_checkpoint_saved",
  "workflow_invocation_finished",
]);
const identifiers = [
  "sessionId",
  "taskId",
  "runId",
  "parentRunId",
  "workflowId",
  "stepId",
  "toolCallId",
  "toolName",
];
const counters = [
  "routeVersion",
  "routingMs",
  "intentCount",
  "routerModelCalls",
  "maxModelCalls",
  "maxToolCalls",
  "modelCall",
  "messageCount",
  "requestedTools",
  "outputChars",
  "modelCalls",
  "toolCalls",
  "keptTurns",
  "droppedTurns",
  "estimatedInputTokens",
  "summaryCalls",
  "compactedTurns",
  "estimatedBefore",
  "estimatedAfter",
  "revision",
  "inputTokens",
  "steps",
  "toolResultChars",
  "modelInputTokens",
  "modelOutputChars",
  "pendingToolCalls",
];
const labels = [
  "routingIntent",
  "routingSource",
  "semanticStatus",
  "source",
  "responseType",
  "status",
  "stage",
  "errorType",
  "errorCode",
  "decision",
  "reasonCode",
  "outcome",
  "code",
  "phase",
  "stopReason",
  "failureStage",
];

/** 只读取选中的数据属性，不调用事件中的 getter 或 toJSON。 */
function own(record: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) return undefined;
  if (!("value" in descriptor)) throw new Error("Invalid trace accessor");
  return descriptor.value;
}

export function traceSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    "LLM_API_KEY",
    "EMBEDDING_API_KEY",
    "AMAP_MAPS_API_KEY",
    "HOWTOCOOK_MCP_TOKEN",
    "USDA_MCP_TOKEN",
    "HOWTOCOOK_MCP_URL",
    "USDA_MCP_URL",
    "DATABASE_URL",
    "TEST_POSTGRES_URL",
    "DB_PASSWORD",
    "PGPASSWORD",
  ]
    .map((key) => env[key]?.trim())
    .filter((value): value is string => Boolean(value));
}

/** 字段名白名单排除正文；标识符异常或包含已知密钥时只保存稳定摘要。 */
export function traceMetadata(event: object, secrets: readonly string[]): Record<string, unknown> {
  const identifier = (value: unknown): string | null => {
    if (value === null) return null;
    if (typeof value !== "string") throw new Error("Invalid trace identifier");
    return /^[A-Za-z0-9_.:-]{1,160}$/.test(value) &&
      !secrets.some((secret) => value.includes(secret))
      ? value
      : `id-${createHash("sha256").update(value).digest("hex").slice(0, 24)}`;
  };
  function fields(record: object): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const key of identifiers) {
      const value = own(record, key);
      if (value !== undefined) result[key] = identifier(value);
    }
    for (const key of counters) {
      const value = own(record, key);
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        throw new Error("Invalid trace counter");
      result[key] = value;
    }
    for (const key of labels) {
      const value = own(record, key);
      if (value !== undefined) result[key] = identifier(value);
    }
    for (const key of ["ok", "cached"]) {
      const value = own(record, key);
      if (value === undefined) continue;
      if (typeof value !== "boolean") throw new Error("Invalid trace flag");
      result[key] = value;
    }
    const names = own(record, "toolNames");
    if (names !== undefined) {
      if (!Array.isArray(names) || names.length > 32) throw new Error("Invalid trace tool list");
      result.toolNames = names.map(identifier);
    }
    return result;
  }
  if (!event || typeof event !== "object") throw new Error("Invalid trace event");
  const type = own(event, "type");
  if (typeof type !== "string" || !eventTypes.has(type)) throw new Error("Unknown trace event");
  const result = { type, ...fields(event) };
  const state = own(event, "state");
  if (state !== undefined)
    Object.assign(result, {
      state: typeof state === "object" && state !== null ? fields(state) : identifier(state),
    });
  if (type === "workflow_policy") {
    const nested = own(event, "event");
    if (
      !nested ||
      typeof nested !== "object" ||
      !["policy_checked", "tool_approval_resolved", "tool_write_state"].includes(
        String(own(nested, "type")),
      )
    )
      throw new Error("Invalid nested trace policy");
    Object.assign(result, { event: traceMetadata(nested, secrets) });
  }
  return result;
}
