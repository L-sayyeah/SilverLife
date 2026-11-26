import type { ToolDiscovery } from "./exposure.js";

export interface SemanticToolSearch {
  search(
    query: string,
    options: {
      readonly topK: number;
      readonly signal?: AbortSignal;
      readonly allowedToolNames?: ReadonlySet<string>;
    },
  ): Promise<
    readonly {
      readonly name: string;
    }[]
  >;
}

export function createSemanticToolDiscovery(retriever: SemanticToolSearch): ToolDiscovery {
  return {
    async discover(query, { limit, eligibleToolNames, signal }) {
      const allowed = new Set(eligibleToolNames);

      if (allowed.size === 0) {
        return [];
      }

      const matches = await retriever.search(query, {
        topK: Math.min(20, Math.max(limit, 10)),
        allowedToolNames: allowed,
        signal,
      });

      return matches
        .filter((hit) => allowed.has(hit.name))
        .slice(0, limit)
        .map((hit) => hit.name);
    },
  };
}
