import type { RegisteredTool, ToolOutcome } from "./registry.ts";
import { SESSION_REUSE_LIMITS } from "../config/limits.ts";

type Success = Extract<ToolOutcome, { ok: true }>;

/** 会话私有的有限内存缓存；Executor 在 Policy 和参数校验之后访问。 */
export class ToolResultCache {
  private readonly entries = new Map<
    string,
    {
      tool: RegisteredTool;
      schema: string;
      expiresAt: number;
      json: string;
    }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  private key(tool: RegisteredTool, args: unknown): string {
    // 参数对象的键顺序不影响命中，字符串值保持原样，不做地名模糊合并。
    return (
      tool.name +
      "\0" +
      JSON.stringify(args, (_key, value: unknown) =>
        value !== null && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
            )
          : value,
      )
    );
  }

  get(tool: RegisteredTool, args: unknown): Success | undefined {
    const key = this.key(tool, args);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (
      entry.tool !== tool ||
      entry.schema !== JSON.stringify(tool.parameters) ||
      entry.expiresAt <= this.now()
    ) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return JSON.parse(entry.json) as Success;
  }

  set(tool: RegisteredTool, args: unknown, outcome: ToolOutcome): void {
    const policy = tool.resultCache;
    if (!outcome.ok || !policy || !Number.isSafeInteger(policy.ttlMs) || policy.ttlMs <= 0) return;
    try {
      if (!policy.shouldCache(outcome.data)) return;
      const key = this.key(tool, args);
      const json = JSON.stringify(outcome);
      if (
        key.length > SESSION_REUSE_LIMITS.cachedKeyChars ||
        json.length > SESSION_REUSE_LIMITS.cachedResultChars
      )
        return;
      this.entries.delete(key);
      this.entries.set(key, {
        tool,
        schema: JSON.stringify(tool.parameters),
        expiresAt: this.now() + policy.ttlMs,
        json,
      });
      while (this.entries.size > SESSION_REUSE_LIMITS.cachedResults)
        this.entries.delete(this.entries.keys().next().value!);
    } catch {
      // 缓存条件或序列化异常只影响缓存，不改变工具执行结果。
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
