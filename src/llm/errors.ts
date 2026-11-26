export type LLMRequestErrorCode =
  | "LLM_FREE_QUOTA_EXHAUSTED"
  | "LLM_AUTHENTICATION_FAILED"
  | "LLM_ACCESS_DENIED"
  | "LLM_RATE_LIMITED"
  | "LLM_SERVICE_UNAVAILABLE"
  | "LLM_MODEL_OR_ENDPOINT_NOT_FOUND"
  | "LLM_REQUEST_REJECTED"
  | "LLM_CONNECTION_TIMEOUT"
  | "LLM_TIMEOUT"
  | "LLM_INVALID_RESPONSE"
  | "LLM_RESPONSE_TRUNCATED"
  | "LLM_IMAGE_INPUT_UNSUPPORTED"
  | "LLM_NETWORK_ERROR";

type FailureKind =
  | "request"
  | "connection_timeout"
  | "timeout"
  | "invalid_response"
  | "truncated"
  | "image_unsupported";
const RESPONSE_FAILURES = {
  image_unsupported: {
    code: "LLM_IMAGE_INPUT_UNSUPPORTED",
    message: "Configured model does not support image input",
  },
  connection_timeout: { code: "LLM_CONNECTION_TIMEOUT", message: "LLM connection timed out" },
  timeout: { code: "LLM_TIMEOUT", message: "Model request timed out" },
  invalid_response: { code: "LLM_INVALID_RESPONSE", message: "Invalid LLM response" },
  truncated: {
    code: "LLM_RESPONSE_TRUNCATED",
    message: "LLM response truncated: refusing to execute partial tool calls",
  },
} as const;

/** Only fixed codes cross the Provider boundary; no remote message, URL or response body. */
export class LLMRequestError extends Error {
  readonly code: LLMRequestErrorCode;
  constructor(
    readonly status: number,
    freeTierOnly = false,
    kind: FailureKind = "request",
  ) {
    const failure = kind === "request" ? undefined : RESPONSE_FAILURES[kind];
    super(
      failure?.message ?? `LLM API request failed: ${status ? `HTTP ${status}` : "network error"}`,
    );
    this.name = "LLMRequestError";
    this.code =
      failure?.code ??
      (status === 403 && freeTierOnly
        ? "LLM_FREE_QUOTA_EXHAUSTED"
        : status === 401
          ? "LLM_AUTHENTICATION_FAILED"
          : status === 403
            ? "LLM_ACCESS_DENIED"
            : status === 429
              ? "LLM_RATE_LIMITED"
              : status === 404
                ? "LLM_MODEL_OR_ENDPOINT_NOT_FOUND"
                : status >= 500
                  ? "LLM_SERVICE_UNAVAILABLE"
                  : status === 0
                    ? "LLM_NETWORK_ERROR"
                    : "LLM_REQUEST_REJECTED");
  }
}

export function llmFailureMessage(error: LLMRequestError): string {
  const messages: Record<LLMRequestErrorCode, string> = {
    LLM_FREE_QUOTA_EXHAUSTED: "回复服务的免费额度已用完，暂时无法继续，需要维护后再试。",
    LLM_AUTHENTICATION_FAILED: "回复服务暂时连接不上，需要维护。请稍后再试。",
    LLM_ACCESS_DENIED: "回复服务暂时用不了，需要维护。请稍后再试。",
    LLM_RATE_LIMITED: "这次没有得到回复，请稍等片刻再试。",
    LLM_SERVICE_UNAVAILABLE: "回复服务暂时用不了，请稍后再试。",
    LLM_MODEL_OR_ENDPOINT_NOT_FOUND: "回复服务的模型或接口配置暂时不可用，需要维护后再试。",
    LLM_REQUEST_REJECTED: "这次消息暂时没能处理，请稍后再试。",
    LLM_CONNECTION_TIMEOUT: "回复服务连接超时，暂时没有取得回答，请稍后再试。",
    LLM_TIMEOUT: "这次等待回复超时了，请稍后再试。",
    LLM_INVALID_RESPONSE: "回复服务这次没有返回可用内容，请稍后再试。",
    LLM_RESPONSE_TRUNCATED: "这次回复不完整，已停止处理。请缩小问题范围后再试。",
    LLM_NETWORK_ERROR: "暂时没有连上回复服务，请稍后再试。",
    LLM_IMAGE_INPUT_UNSUPPORTED: "图片已经收到，但当前回复模型不支持看图，需要配置视觉模型后再试。",
  };
  return messages[error.code];
}

/** Read at most 16 KiB and retain only one known code, discarding all remote text. */
export async function isFreeTierOnly(response: Response): Promise<boolean> {
  if (response.status !== 403 || !response.body) return false;
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > 16 * 1024) return false;
      chunks.push(item.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!data || typeof data !== "object") return false;
    const nested =
      "error" in data && data.error && typeof data.error === "object" ? data.error : data;
    return (
      ("code" in nested && nested.code === "AllocationQuota.FreeTierOnly") ||
      ("type" in nested && nested.type === "AllocationQuota.FreeTierOnly")
    );
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}
