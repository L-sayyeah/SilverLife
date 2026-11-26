import type { MemoryPrincipal } from "../persistence/types.js";
import type { PgUserProfileStore } from "./store.js";
import {
  renderProfileProjection,
  profileProjectionLimits,
  type ProfileProjection,
} from "./types.js";

/** Read-only projection service. Must be called by a trusted session boundary. */
export class UserProfileContextService {
  constructor(private readonly store: PgUserProfileStore) {}
  async loadForAgent(
    p: MemoryPrincipal,
    options: { maxFacts?: number; maxChars?: number } = {},
  ): Promise<ProfileProjection> {
    const { maxFacts, maxChars } = profileProjectionLimits(options);
    const facts = await this.store.list(p, { limit: Math.max(1, Math.min(maxFacts * 3, 100)) });
    return renderProfileProjection(facts.items, {
      maxFacts,
      maxChars,
      hasMore: facts.nextCursor !== null,
    });
  }
}
