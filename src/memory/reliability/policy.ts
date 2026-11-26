import { assertIdentity, type MemoryPrincipal } from "../persistence/types.js";

export class MemoryReliabilityError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "MemoryReliabilityError";
  }
}

export function trustedOwner(p: MemoryPrincipal): string {
  if (!p || typeof p !== "object")
    throw new MemoryReliabilityError("UNAUTHENTICATED_MEMORY_PRINCIPAL");
  const owner = p.userId;
  assertIdentity(owner, "USER_ID");
  return owner;
}

/** Avoid a bulk deletion caused by missing/zero/invalid retention values. */
export function requireRetentionPolicy(options: { days: number; limit: number }): void {
  if (!options || typeof options !== "object")
    throw new MemoryReliabilityError("INVALID_RETENTION_DAYS");
  if (!Number.isSafeInteger(options.days) || options.days < 1 || options.days > 36500)
    throw new MemoryReliabilityError("INVALID_RETENTION_DAYS");
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 500)
    throw new MemoryReliabilityError("INVALID_RETENTION_BATCH_SIZE");
}

export function requireBatchSize(limit: number, max = 500): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max)
    throw new MemoryReliabilityError("INVALID_MAINTENANCE_BATCH_SIZE");
  return limit;
}
