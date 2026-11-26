import type { ToolSpec } from "../registry.ts";

/** 检索器可以由 Embedding + Reranker 实现；不能在这里执行工具。 */
export interface ToolDiscovery {
  discover(
    query: string,
    options: {
      readonly limit: number;
      readonly eligibleToolNames: readonly string[];
      readonly signal?: AbortSignal;
    },
  ): Promise<readonly string[]>;
}

export interface ToolExposureOptions {
  readonly discovery: ToolDiscovery;
  /** 总数包含 alwaysVisibleToolNames；默认 12。 */
  readonly maxActiveTools?: number;
  /** 核心/发现工具可常驻，但仍要经过 Policy 可调用性过滤。 */
  readonly alwaysVisibleToolNames?: readonly string[];
  /** H4.3 显式开启模型主动搜索；不配置则完全保留 H4.2 行为。 */
  readonly agenticSearch?: {
    /** 每次 Agent Run 的 searchTools 最大调用次数；默认 6。 */
    readonly maxSearchCallsPerRun?: number;
    /** 初始语义检索最多激活多少个业务工具；默认预留一个后续加载位置。 */
    readonly maxInitialTools?: number;
    /** 模型主动搜索单次最长等待毫秒数；默认 15000。 */
    readonly searchTimeoutMs?: number;
  };
}

/** 一次 AgentRuntime.run() 创建一个实例，绝不写入全局 ToolRegistry。 */
export class RunToolExposure {
  private readonly eligible = new Map<string, ToolSpec>();
  private readonly active = new Set<string>();

  constructor(
    specs: readonly ToolSpec[],
    readonly maxActiveTools: number,
    alwaysVisibleToolNames: readonly string[] = [],
  ) {
    if (!Number.isSafeInteger(maxActiveTools) || maxActiveTools < 1 || maxActiveTools > 32) {
      throw new Error("Invalid maxActiveTools");
    }
    for (const spec of structuredClone(specs)) {
      if (this.eligible.has(spec.name)) throw new Error("Duplicate eligible ToolSpec");
      this.eligible.set(spec.name, spec);
    }
    if (new Set(alwaysVisibleToolNames).size !== alwaysVisibleToolNames.length) {
      throw new Error("Duplicate always-visible tool names");
    }
    for (const name of alwaysVisibleToolNames) {
      if (!this.eligible.has(name)) {
        throw new Error(`Always-visible tool is not callable: ${name}`);
      }
      if (this.active.size >= this.maxActiveTools) {
        throw new Error("Always-visible tools exceed exposure budget");
      }
      this.active.add(name);
    }
  }

  remainingSlots(): number {
    return this.maxActiveTools - this.active.size;
  }

  /** 只激活当前 Registry/Policy 允许的工具；超额结果忽略，不扩权。 */
  activate(names: readonly string[]): readonly string[] {
    if (!Array.isArray(names) || names.length > 128) {
      throw new Error("Invalid tool discovery result");
    }
    if (!names.every((name) => typeof name === "string")) {
      throw new Error("Invalid discovered tool name");
    }
    const added: string[] = [];
    for (const name of names) {
      if (!this.eligible.has(name) || this.active.has(name)) continue;
      if (this.remainingSlots() === 0) break;
      this.active.add(name);
      added.push(name);
    }
    return added;
  }

  /** 当前 Run 允许发现的 ToolSpec 名称，包含未激活工具。 */
  listEligibleNames(): string[] {
    return [...this.eligible.keys()];
  }

  has(name: string): boolean {
    return this.active.has(name);
  }

  touch(name: string): void {
    if (this.active.delete(name)) this.active.add(name);
  }

  listActiveNames(): string[] {
    return [...this.active];
  }

  listSpecs(): ToolSpec[] {
    // 保持注册时的顺序，避免发现结果改变模型工具顺序的不可解释波动。
    return structuredClone(
      [...this.eligible.entries()]
        .filter(([name]) => this.active.has(name))
        .map(([, spec]) => spec),
    );
  }
}
