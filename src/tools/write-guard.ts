import { createHash } from "node:crypto";

export interface WriteLease {
  readonly key: string;
  readonly token: symbol;
}

export type WriteGuardRejection =
  "TOOL_WRITE_IN_PROGRESS" | "TOOL_WRITE_OUTCOME_UNKNOWN" | "TOOL_WRITE_GUARD_FULL";

/** 会话内写入防重入。只保存参数摘要；不替代远端幂等或持久化执行账本。 */
export class ToolWriteGuard {
  private readonly entries = new Map<string, { token: symbol; state: "pending" | "unknown" }>();

  constructor(private readonly maxEntries = 256) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 10_000)
      throw new Error("Invalid write guard capacity");
  }

  private key(name: string, args: unknown): string {
    const canonical = JSON.stringify(args, (_key, value: unknown) =>
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : value,
    );
    return createHash("sha256")
      .update(JSON.stringify([name, canonical]))
      .digest("hex");
  }

  reserve(name: string, args: unknown): { lease: WriteLease } | { error: WriteGuardRejection } {
    const key = this.key(name, args);
    const previous = this.entries.get(key);
    if (previous)
      return {
        error:
          previous.state === "pending" ? "TOOL_WRITE_IN_PROGRESS" : "TOOL_WRITE_OUTCOME_UNKNOWN",
      };
    // 不驱逐未知写入，容量满时明确拒绝。
    if (this.entries.size >= this.maxEntries) return { error: "TOOL_WRITE_GUARD_FULL" };
    const token = Symbol("write-attempt");
    this.entries.set(key, { token, state: "pending" });
    return { lease: { key, token } };
  }

  release(lease: WriteLease): void {
    if (this.entries.get(lease.key)?.token === lease.token) this.entries.delete(lease.key);
  }

  markUnknown(lease: WriteLease): void {
    const entry = this.entries.get(lease.key);
    if (entry?.token === lease.token) entry.state = "unknown";
  }

  /** 只供可信应用在完成外部状态核查后调用；模型及 ToolResult 无权清除此记录。 */
  reconcile(name: string, args: unknown): boolean {
    const key = this.key(name, args);
    if (this.entries.get(key)?.state !== "unknown") return false;
    return this.entries.delete(key);
  }
}
