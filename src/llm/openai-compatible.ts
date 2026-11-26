import type { AgentMessage, ModelResponse, ToolCall } from "../agent/types.ts";
import { assertAgentMessages } from "../agent/messages.ts";
import type { LLMProvider, ToolSpec, ModelCallOptions } from "./provider.js";
import { LLMRequestError, isFreeTierOnly } from "./errors.ts";
import { IMAGE_LIMITS } from "../agent/images.ts";
// OpenAI-compatible API 使用的工具调用格式
interface ChatFunctionCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

// 模型 API 的消息格式
type ChatMessage =
  | {
      role: "system" | "user";
      content:
        | string
        | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
    }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: ChatFunctionCall[];
    }
  | {
      role: "tool";
      tool_call_id: string;
      content: string;
    };

export interface OpenAICompatibleOptions {
  apiKey: string;
  model: string;

  // 例如 https://api.openai.com/v1
  // 不包含 /chat/completions
  baseUrl: string;

  timeoutMs?: number;
  /** Provider extension, set only for a configured compatible thinking model. */
  enableThinking?: boolean;
  temperature?: number;

  // 允许测试时注入模拟 fetch
  fetchImpl?: typeof fetch;
}

// 判断 unknown 是否是普通对象
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * SilverLife 内部消息 -> API 消息
 */
export function toChatMessages(
  messages: AgentMessage[],
  imageData = new Map<string, string>(),
): ChatMessage[] {
  assertAgentMessages(messages);
  return messages.map((message): ChatMessage => {
    switch (message.role) {
      case "system":
      case "user":
        return {
          role: message.role,
          content:
            message.role === "user" && message.images?.length
              ? [
                  { type: "text", text: message.content },
                  ...message.images.map((image) => {
                    const url = imageData.get(image.id);
                    if (!url || !url.startsWith(`data:${image.mimeType};base64,`))
                      throw new Error("IMAGE_CONTENT_UNAVAILABLE");
                    return { type: "image_url" as const, image_url: { url } };
                  }),
                ]
              : message.content,
        };

      case "assistant":
        return {
          role: "assistant",
          content: message.content,

          ...(message.toolCalls?.length
            ? {
                tool_calls: message.toolCalls.map((call) => ({
                  id: call.id,
                  type: "function" as const,
                  function: {
                    name: call.name,
                    arguments: call.argumentsJson,
                  },
                })),
              }
            : {}),
        };

      case "tool":
        return {
          role: "tool",
          tool_call_id: message.toolCallId,
          content: message.content,
        };
    }
  });
}

/**
 * 解析真实模型响应：
 *
 * 1. final：模型生成自然语言回答
 * 2. tool_calls：模型要求执行工具
 */
export function parseChatCompletion(payload: unknown): ModelResponse {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    throw new LLMRequestError(200, false, "invalid_response");
  }

  const choice: unknown = payload.choices[0];

  if (!isRecord(choice) || !isRecord(choice.message)) {
    throw new LLMRequestError(200, false, "invalid_response");
  }

  // 模型生成因 Token 限制被截断
  if (choice.finish_reason === "length") {
    throw new LLMRequestError(200, false, "truncated");
  }

  if (choice.finish_reason === "content_filter") {
    throw new LLMRequestError(200, false, "invalid_response");
  }

  const message = choice.message;

  // 情况 A：模型请求执行工具
  if (message.tool_calls !== undefined && message.tool_calls !== null) {
    if (!Array.isArray(message.tool_calls)) {
      throw new LLMRequestError(200, false, "invalid_response");
    }

    if (message.tool_calls.length > 0) {
      const calls: ToolCall[] = message.tool_calls.map((item: unknown) => {
        if (
          !isRecord(item) ||
          item.type !== "function" ||
          typeof item.id !== "string" ||
          !isRecord(item.function) ||
          typeof item.function.name !== "string" ||
          typeof item.function.arguments !== "string"
        ) {
          throw new LLMRequestError(200, false, "invalid_response");
        }

        return {
          id: item.id,
          name: item.function.name,
          argumentsJson: item.function.arguments,
        };
      });

      return {
        type: "tool_calls",
        calls,
        content: typeof message.content === "string" ? message.content : null,
      };
    }
  }

  // 服务声明要调用工具，却没有有效调用
  if (choice.finish_reason === "tool_calls") {
    throw new LLMRequestError(200, false, "invalid_response");
  }

  // 情况 B：模型直接回答
  if (typeof message.content === "string" && message.content.trim()) {
    return {
      type: "final",
      content: message.content,
    };
  }

  // 部分服务提供拒答字段
  if (typeof message.refusal === "string" && message.refusal.trim()) {
    return {
      type: "final",
      content: message.refusal,
    };
  }

  throw new LLMRequestError(200, false, "invalid_response");
}

/**
 * 真实 LLM Provider
 */
export class OpenAICompatibleProvider implements LLMProvider {
  private readonly endpoint: string;
  private readonly http: typeof fetch;
  private readonly timeoutMs: number;
  private readonly imageInputUnsupported: boolean;

  constructor(private readonly options: OpenAICompatibleOptions) {
    if (
      options.temperature !== undefined &&
      (!Number.isFinite(options.temperature) || options.temperature < 0 || options.temperature > 2)
    )
      throw new Error("Invalid model sampling temperature");
    if (!options.model.trim() || !options.apiKey.trim()) {
      throw new Error("LLM_MODEL and LLM_API_KEY are required");
    }

    const timeoutMs = options.timeoutMs ?? 60_000;

    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error("timeoutMs must be a positive integer");
    }

    const base = options.baseUrl.replace(/\/+$/, "");
    const parsed = new URL(base);

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("LLM_BASE_URL must be an HTTP(S) URL");
    }

    this.endpoint = `${base}/chat/completions`;
    // Alibaba's documented immutable text-only snapshot. Do not infer capability
    // for other vendors or newer DeepSeek versions from a family-name regex.
    this.imageInputUnsupported =
      parsed.hostname.endsWith(".aliyuncs.com") &&
      options.model.toLowerCase() === "deepseek-v4-flash-0731";
    this.http = options.fetchImpl ?? fetch;
    this.timeoutMs = timeoutMs;
  }

  async generate(
    messages: AgentMessage[],
    tools: ToolSpec[],
    options: ModelCallOptions = {},
  ): Promise<ModelResponse> {
    assertAgentMessages(messages);
    const images = messages.flatMap((m) => (m.role === "user" ? (m.images ?? []) : []));
    if (images.length && this.imageInputUnsupported)
      throw new LLMRequestError(0, false, "image_unsupported");
    if (images.length > IMAGE_LIMITS.perContext) throw new Error("IMAGE_CONTEXT_LIMIT");
    const imageData = new Map<string, string>();
    if (images.length && !options.resolveImage) throw new Error("IMAGE_CONTENT_UNAVAILABLE");
    await Promise.all(
      [...new Map(images.map((image) => [image.id, image])).values()].map(async (image) => {
        options.signal?.throwIfAborted();
        imageData.set(image.id, await options.resolveImage!(image, options.signal));
      }),
    );
    options.signal?.throwIfAborted();
    if (
      options.maxOutputTokens !== undefined &&
      (!Number.isSafeInteger(options.maxOutputTokens) ||
        options.maxOutputTokens < 1 ||
        options.maxOutputTokens > 16384)
    )
      throw new Error("Invalid model output budget");
    // 构建 Chat Completions 请求
    const request = {
      model: this.options.model,

      messages: toChatMessages(messages, imageData),
      ...(this.options.enableThinking !== undefined
        ? { enable_thinking: this.options.enableThinking }
        : {}),
      ...(this.options.temperature !== undefined ? { temperature: this.options.temperature } : {}),
      ...(options.maxOutputTokens !== undefined ? { max_tokens: options.maxOutputTokens } : {}),

      ...(tools.length > 0
        ? {
            tools: tools.map((tool) => ({
              type: "function" as const,

              function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
              },
            })),

            tool_choice: "auto" as const,
          }
        : {}),
    };
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);

    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    // 向真实模型发送请求
    let response: Response;
    try {
      response = await this.http(this.endpoint, {
        method: "POST",

        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,

          "Content-Type": "application/json",
        },

        body: JSON.stringify(request),

        signal: signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (timeoutSignal.aborted) throw new LLMRequestError(0, false, "timeout");
      const cause = isRecord(error) || error instanceof Error ? error.cause : undefined;
      if (isRecord(cause) && ["UND_ERR_CONNECT_TIMEOUT", "ETIMEDOUT"].includes(String(cause.code)))
        throw new LLMRequestError(0, false, "connection_timeout");
      throw new LLMRequestError(0);
    }

    if (!response.ok) {
      // 避免将可能含有敏感内容的响应正文
      // 直接暴露给终端或用户
      throw new LLMRequestError(response.status, await isFreeTierOnly(response));
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (timeoutSignal.aborted) throw new LLMRequestError(0, false, "timeout");
      throw error instanceof SyntaxError
        ? new LLMRequestError(response.status, false, "invalid_response")
        : new LLMRequestError(0);
    }

    return parseChatCompletion(payload);
  }
}
