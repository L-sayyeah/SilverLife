import type { MemoryPrincipal } from "../persistence/types.js";
import type { UserProfileContextService } from "../profile/manager.js";
import type { ProfileProjection } from "../profile/types.js";
import type { PgCrossSessionMemoryRetriever } from "./retriever.js";
import {
  renderMemoryProjection,
  memoryProjectionLimits,
  type MemoryProjection,
  type MemorySearchOptions,
  type MemorySearchResult,
} from "./types.js";

/**
 * A trusted application boundary chooses whether the user's current request
 * explicitly asks for historic conversation content.
 * Neither the model nor a Tool argument may supply the MemoryPrincipal.
 */
export class CrossSessionMemoryService {
  constructor(
    private readonly profiles: UserProfileContextService,
    private readonly retriever: PgCrossSessionMemoryRetriever,
  ) {}

  /** Default per-turn context: only *current active* M3 facts, never historic chat. */
  async loadDefaultProfile(
    p: MemoryPrincipal,
    options: {
      maxFacts?: number;
      maxChars?: number;
    } = {},
  ): Promise<ProfileProjection> {
    return this.profiles.loadForAgent(p, options);
  }

  /** Only call after trusted app recognizes explicit user intent to recall old chat. */
  async recallHistory(
    p: MemoryPrincipal,
    query: string,
    options: MemorySearchOptions & { maxChars?: number } = {},
  ): Promise<{ result: MemorySearchResult; projection: MemoryProjection }> {
    const limits = memoryProjectionLimits(options);
    const result = await this.retriever.search(p, query, {
      maxProfiles: limits.maxProfiles,
      maxHistory: limits.maxHistory,
      excludeSessionId: options.excludeSessionId,
    });
    const projection = renderMemoryProjection(result, {
      ...limits,
      includeHistory: true,
    });
    return { result, projection };
  }
  async recentHistory(
    p: MemoryPrincipal,
    options: MemorySearchOptions & { maxChars?: number } = {},
  ) {
    const limits = memoryProjectionLimits(options);
    const history = await this.retriever.listRecentUserHistory(p, {
      excludeSessionId: options.excludeSessionId,
      limit: limits.maxHistory,
    });
    const result: MemorySearchResult = {
      query: "recent",
      terms: [],
      profiles: [],
      history,
      historyExaminedLimit: limits.maxHistory,
      profilesTruncated: false,
      historyTruncated: history.length === limits.maxHistory,
    };
    return {
      result,
      projection: renderMemoryProjection(result, { ...limits, includeHistory: true }),
    };
  }
}
