import type { EmbeddingProvider } from "./semantic-retriever.ts";

export interface EmbeddingConfig {
  endpoint: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpEmbeddingProvider implements EmbeddingProvider {
  constructor(private readonly config: EmbeddingConfig) {
    const url = new URL(config.endpoint);

    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) {
      throw new Error("Invalid embedding endpoint protocol");
    }

    if (!config.model.trim()) {
      throw new Error("Embedding model required");
    }
  }

  async embed(
    texts: readonly string[],
    options: {
      signal?: AbortSignal;
    } = {},
  ): Promise<readonly number[][]> {
    if (texts.length === 0) return [];

    const timeout = AbortSignal.timeout(this.config.timeoutMs ?? 30_000);

    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    const response = await (this.config.fetchImpl ?? fetch)(this.config.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model,
        input: texts,
      }),
      signal,
    });

    if (!response.ok) {
      // 不回显响应正文，以免泄露凭证
      throw new Error(`Embedding request failed: HTTP ${response.status}`);
    }

    const payload: unknown = await response.json();

    if (
      typeof payload !== "object" ||
      payload === null ||
      !("data" in payload) ||
      !Array.isArray(payload.data)
    ) {
      throw new Error("Invalid embedding response");
    }

    const ordered: Array<number[] | undefined> = new Array(texts.length).fill(undefined);

    for (const item of payload.data) {
      if (
        typeof item !== "object" ||
        item === null ||
        !("index" in item) ||
        !("embedding" in item) ||
        !Number.isSafeInteger(item.index) ||
        typeof item.index !== "number" ||
        item.index < 0 ||
        item.index >= texts.length ||
        !Array.isArray(item.embedding) ||
        !item.embedding.every(
          (value: unknown) => typeof value === "number" && Number.isFinite(value),
        ) ||
        ordered[item.index] !== undefined
      ) {
        throw new Error("Invalid embedding item");
      }

      ordered[item.index] = item.embedding as number[];
    }

    if (ordered.some((item) => !item)) {
      throw new Error("Missing embedding vectors");
    }

    return ordered as number[][];
  }
}
