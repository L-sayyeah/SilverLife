/**
 * SilverLife H4.1
 *
 * Semantic Tool Retriever
 *
 * 只负责语义检索，不负责：
 * - 工具执行
 * - Policy 授权
 * - Tool Schema 暴露
 * - LLM Reranking
 */

export interface EmbeddingProvider {
  embed(
    texts: readonly string[],
    options?: {
      signal?: AbortSignal;
    },
  ): Promise<readonly (readonly number[])[]>;
}

export interface ToolKnowledge {
  readonly name: string;
  readonly description: string;

  readonly capabilities: readonly string[];
  readonly useCases: readonly string[];
  readonly limitations: readonly string[];

  readonly inputSummary: string;
  readonly effect: "read" | "write";
}

export interface ToolCandidate {
  readonly name: string;
  readonly description: string;
  readonly similarity: number;
  readonly knowledge: ToolKnowledge;
}

export interface SemanticSearchOptions {
  readonly topK?: number;
  readonly minSimilarity?: number;
  readonly signal?: AbortSignal;
  readonly allowedToolNames?: ReadonlySet<string>;
}

interface IndexedTool {
  readonly knowledge: ToolKnowledge;
  readonly vector: readonly number[];
}

const MAX_TOOLS = 512;
const MAX_CARD_CHARS = 4096;
const INDEX_BATCH_SIZE = 16;

function normalizeVector(vector: readonly number[]): number[] {
  if (vector.length === 0 || vector.length > 8192 || !vector.every(Number.isFinite)) {
    throw new Error("Invalid embedding vector");
  }

  const norm = Math.hypot(...vector);

  if (!Number.isFinite(norm) || norm <= 0) {
    throw new Error("Zero or invalid embedding norm");
  }

  return vector.map((value) => value / norm);
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new Error("Embedding dimension mismatch");
  }

  let score = 0;

  for (let i = 0; i < a.length; i++) {
    score += a[i]! * b[i]!;
  }

  return Math.max(-1, Math.min(1, score));
}

function createEmbeddingText(tool: ToolKnowledge): string {
  return [
    `工具名称：${tool.name}`,
    `工具描述：${tool.description}`,

    "工具能力：",
    ...tool.capabilities.map((item) => `- ${item}`),

    "适用场景：",
    ...tool.useCases.map((item) => `- ${item}`),

    "不适用场景：",
    ...tool.limitations.map((item) => `- ${item}`),

    `输入条件：${tool.inputSummary}`,
  ].join("\n");
}

function validateTool(value: ToolKnowledge): ToolKnowledge {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value.name)) {
    throw new Error(`Invalid tool name: ${value.name}`);
  }

  if (value.effect !== "read" && value.effect !== "write") {
    throw new Error("Invalid tool effect");
  }

  const fields = [
    value.description,
    value.inputSummary,
    ...value.capabilities,
    ...value.useCases,
    ...value.limitations,
  ];

  if (!fields.every((field) => typeof field === "string")) {
    throw new Error("Invalid tool knowledge fields");
  }

  if (
    value.capabilities.length > 16 ||
    value.useCases.length > 16 ||
    value.limitations.length > 16
  ) {
    throw new Error("Too many tool knowledge entries");
  }

  const copy: ToolKnowledge = {
    name: value.name,
    description: value.description,
    capabilities: [...value.capabilities],
    useCases: [...value.useCases],
    limitations: [...value.limitations],
    inputSummary: value.inputSummary,
    effect: value.effect,
  };

  if (createEmbeddingText(copy).length > MAX_CARD_CHARS) {
    throw new Error("Tool knowledge card too large");
  }

  return copy;
}

export class SemanticToolRetriever {
  private index: readonly IndexedTool[] = [];
  private dimension: number | null = null;
  private ready = false;

  constructor(private readonly embeddings: EmbeddingProvider) {}

  /**
   * 启动阶段调用一次。
   *
   * 所有工具完成向量化后才提交新索引，
   * 防止部分工具 Embedding 失败造成半成品。
   */
  async build(tools: readonly ToolKnowledge[], signal?: AbortSignal): Promise<void> {
    if (this.ready) {
      throw new Error("Tool index already initialized");
    }

    if (tools.length === 0 || tools.length > MAX_TOOLS) {
      throw new Error("Invalid tool catalog size");
    }

    const names = new Set<string>();

    const validated = tools.map((tool) => {
      const copy = validateTool(tool);

      if (names.has(copy.name)) {
        throw new Error(`Duplicate tool: ${copy.name}`);
      }

      names.add(copy.name);

      return copy;
    });

    const next: IndexedTool[] = [];
    let dimension: number | null = null;

    for (let offset = 0; offset < validated.length; offset += INDEX_BATCH_SIZE) {
      if (signal?.aborted) {
        throw new Error("Tool indexing cancelled");
      }

      const batch = validated.slice(offset, offset + INDEX_BATCH_SIZE);

      const vectors = await this.embeddings.embed(batch.map(createEmbeddingText), { signal });

      if (vectors.length !== batch.length) {
        throw new Error("Embedding count mismatch");
      }

      for (let i = 0; i < batch.length; i++) {
        const vector = normalizeVector(vectors[i]!);

        if (dimension === null) {
          dimension = vector.length;
        } else if (vector.length !== dimension) {
          throw new Error("Inconsistent embedding dimension");
        }

        next.push({
          knowledge: batch[i]!,
          vector,
        });
      }
    }

    if (signal?.aborted) {
      throw new Error("Tool indexing cancelled");
    }

    this.index = next;
    this.dimension = dimension;
    this.ready = true;
  }

  /**
   * 对用户自然语言需求进行语义搜索。
   *
   * 不自动授权，不加载 Tool Schema。
   */
  async search(query: string, options: SemanticSearchOptions = {}): Promise<ToolCandidate[]> {
    if (!this.ready) {
      throw new Error("Tool index not initialized");
    }

    const topK = options.topK ?? 10;
    const minSimilarity = options.minSimilarity ?? -1;

    if (!query.trim() || query.length > 512) {
      throw new Error("Invalid tool search query");
    }

    if (!Number.isSafeInteger(topK) || topK < 1 || topK > 20) {
      throw new Error("Invalid tool search topK");
    }

    if (!Number.isFinite(minSimilarity) || minSimilarity < -1 || minSimilarity > 1) {
      throw new Error("Invalid similarity threshold");
    }

    if (options.signal?.aborted) {
      throw new Error("Tool search cancelled");
    }

    const vectors = await this.embeddings.embed([query], { signal: options.signal });

    if (vectors.length !== 1) {
      throw new Error("Invalid query embedding count");
    }

    const queryVector = normalizeVector(vectors[0]!);

    if (queryVector.length !== this.dimension) {
      throw new Error("Query embedding dimension mismatch");
    }

    if (options.signal?.aborted) {
      throw new Error("Tool search cancelled");
    }

    return (
      this.index
        // 在排序和 topK 截断之前过滤，避免其他工具占满当前 Run 的候选位置。
        .filter(
          ({ knowledge }) =>
            options.allowedToolNames === undefined || options.allowedToolNames.has(knowledge.name),
        )
        .map(({ knowledge, vector }) => ({
          name: knowledge.name,
          description: knowledge.description,
          similarity: cosineSimilarity(queryVector, vector),
          knowledge: {
            ...knowledge,
            capabilities: [...knowledge.capabilities],
            useCases: [...knowledge.useCases],
            limitations: [...knowledge.limitations],
          },
        }))
        .filter((item) => item.similarity >= minSimilarity)
        .sort((a, b) => b.similarity - a.similarity || a.name.localeCompare(b.name))
        .slice(0, topK)
    );
  }

  size(): number {
    return this.index.length;
  }
}
