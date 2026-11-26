import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../src/memory/persistence/session-repository.ts";
import { PgUserProfileStore } from "../src/memory/profile/store.ts";
import { UserProfileContextService } from "../src/memory/profile/manager.ts";

async function main() {
  loadProjectEnv();
  const db = new PgMemoryDatabase(readTestDatabaseOptions());
  const principal = { userId: `m3_smoke_${randomUUID()}` };
  let registered = false;
  try {
    await db.migrate();
    await new PgSessionRepository(db).registerUser(principal.userId);
    registered = true;
    const store = new PgUserProfileStore(db);
    const key = { category: "communication" as const, key: "answer_style" };
    const first = await store.put(principal, {
      ...key,
      text: "Synthetic concise answer preference",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const updated = await store.put(principal, {
      ...key,
      text: "Synthetic detailed answer preference",
      expectedVersion: first.version,
      source: { kind: "user_direct" },
    });
    const projection = await new UserProfileContextService(store).loadForAgent(principal);
    if (updated.version !== 2 || projection.selected !== 1)
      throw new Error("M3_PROFILE_WRITE_FAILED");
    await store.forget(principal, key, updated.version);
    const empty = await new UserProfileContextService(store).loadForAgent(principal);
    if (empty.selected !== 0 || !(await store.isSuppressed(principal, key)))
      throw new Error("M3_FORGET_FAILED");
    console.log("[Memory] M3 profile create, CAS update, projection and forget passed");
  } finally {
    try {
      if (registered) await db.query("DELETE FROM users WHERE id=$1", [principal.userId]);
    } finally {
      await db.close();
    }
  }
}
await main().catch(() => {
  console.error(
    "[Memory] M3 smoke failed; check test database configuration, schema permissions and connectivity.",
  );
  process.exitCode = 1;
});
