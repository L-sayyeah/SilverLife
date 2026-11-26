/**
 * 本地内容预算的统一默认值。字符数按 JavaScript string.length 计算；
 * Token 是本地估算值，Checkpoint 按 UTF-8 字节计量。
 * 各层独立生效；单工具预算包含 JSON 序列化及包装开销。
 */
export const DEFAULT_CONTENT_LIMITS = Object.freeze({
  mcpTextChars: 64_000,
  // 仅用于可信配置显式启用 JSON 格式空白压缩的服务；压缩后仍检查服务的文本上限。
  mcpJsonInputChars: 512_000,
  toolResultChars: 128_000,
  runToolResultChars: 256_000,
  contextInputTokens: 128_000,
  skillResultChars: 64_000,
  skillFileBytes: 512 * 1024,
  catalogChars: 16_000,
  workflowModelInputTokens: 128_000,
  workflowModelOutputChars: 16_000,
  summaryRequestTokens: 64_000,
  summaryChars: 8_000,
  workflowHistoryChars: 16_000,
  workflowInputChars: 16_000,
  workflowCheckpointBytes: 1024 * 1024,
});

/** 周菜单需要更大的完整结果；预留字符串转义和 JSON 包装空间。 */
export const HOWTOCOOK_CONTENT_LIMITS = Object.freeze({
  mcpTextChars: 256_000,
  toolResultChars: 2 * 256_000 + 4096,
  runToolResultChars: 1024 * 1024,
});

/** 每次 Agent Run / Workflow run、resume 的调用预算；显式选项可覆盖。 */
export const DEFAULT_EXECUTION_LIMITS = Object.freeze({
  agentModelCalls: 16,
  agentToolCalls: 32,
  toolSearchCalls: 6,
  activeTools: 12,
  workflowSteps: 32,
  workflowToolCalls: 24,
  workflowModelCalls: 8,
});

/** 仅限制会话内复用状态的容量，不改变工具实际输出预算。 */
export const SESSION_REUSE_LIMITS = Object.freeze({
  restoredTools: 8,
  reservedToolSlots: 3,
  cachedResults: 32,
  cachedResultChars: 16_000,
  cachedKeyChars: 4096,
  geocodeTtlMs: 5 * 60_000,
});
