import type { RunMemoryContext } from "../agent/memory-context.ts";
import type { MemoryPrincipal } from "./persistence/types.ts";
import type { CrossSessionMemoryService } from "./retrieval/manager.ts";
import type { HistoryMemoryHit } from "./retrieval/types.ts";
import type { HistoryRecallMode } from "./intent.ts";

/** The host supplies identity and explicit recall intent; no model calls or inferred facts. */
export class RuntimeMemoryContextLoader {
  constructor(private readonly memory: CrossSessionMemoryService) {}

  async load(
    principal: MemoryPrincipal,
    sessionId: string,
    query: string,
    recallHistory = false,
    options: {
      mode?: HistoryRecallMode;
      onHistory?: (hits: readonly HistoryMemoryHit[], truncated: boolean) => Promise<void> | void;
    } = {},
  ): Promise<RunMemoryContext> {
    const profile = await this.memory.loadDefaultProfile(principal, {
      maxFacts: 8,
      maxChars: 1800,
    });
    const result: { profile?: string; history?: string } = {};
    if (profile.selected > 0 || profile.truncated) result.profile = profile.content;
    if (recallHistory) {
      const limits = {
        excludeSessionId: sessionId,
        maxProfiles: 0,
        maxHistory: 4,
        maxChars: 3200,
      };
      const recalled =
        options.mode === "recent"
          ? await this.memory.recentHistory(principal, limits)
          : await this.memory.recallHistory(principal, query.slice(0, 256), limits);
      await options.onHistory?.(recalled.result.history, recalled.projection.truncated);
      if (recalled.projection.selectedHistory > 0 || recalled.projection.truncated)
        result.history = recalled.projection.content;
    }
    return result;
  }
}
