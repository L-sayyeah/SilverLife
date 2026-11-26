import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../src/memory/persistence/conversation-store.ts";
import { PgUserProfileStore } from "../src/memory/profile/store.ts";
import { UserProfileContextService } from "../src/memory/profile/manager.ts";
import { PgCrossSessionMemoryRetriever } from "../src/memory/retrieval/retriever.ts";
import { CrossSessionMemoryService } from "../src/memory/retrieval/manager.ts";

async function main() {
  loadProjectEnv();
  const db = new PgMemoryDatabase(readTestDatabaseOptions());
  const principal = { userId: `m4_smoke_${randomUUID()}` };
  let registered = false;
  try {
    await db.migrate();
    const sessions = new PgSessionRepository(db);
    await sessions.registerUser(principal.userId);
    registered = true;
    const previous = await sessions.create(principal, "Synthetic previous session");
    const current = await sessions.create(principal, "Synthetic active session");
    const conversations = new PgConversationStore(db, sessions);
    await conversations.startTurn(principal, previous.id, {
      requestId: "smoke",
      input: "Synthetic preference for mild recipes",
    });
    await conversations.finishTurn(principal, previous.id, {
      requestId: "smoke",
      status: "completed",
      output: "Synthetic acknowledgment",
    });
    const profiles = new PgUserProfileStore(db);
    const fact = await profiles.put(principal, {
      category: "food",
      key: "taste",
      text: "Synthetic preference for mild recipes",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const service = new CrossSessionMemoryService(
      new UserProfileContextService(profiles),
      new PgCrossSessionMemoryRetriever(db, profiles),
    );
    const defaults = await service.loadDefaultProfile(principal);
    const recall = await service.recallHistory(principal, "mild", { excludeSessionId: current.id });
    if (
      defaults.selected !== 1 ||
      recall.projection.selectedHistory !== 1 ||
      recall.result.history[0]?.sessionId !== previous.id
    )
      throw new Error("M4_RECALL_FAILED");
    await profiles.forget(principal, fact, fact.version);
    if ((await service.loadDefaultProfile(principal)).selected !== 0)
      throw new Error("M4_FORGET_FAILED");
    await sessions.delete(principal, previous.id);
    if ((await service.recallHistory(principal, "mild")).result.history.length !== 0)
      throw new Error("M4_SOURCE_DELETE_FAILED");
    console.log(
      "[Memory] M4 profile defaults, explicit recall, provenance, forget and source deletion passed",
    );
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
    "[Memory] M4 smoke failed; check test database configuration, pg_trgm permissions and connectivity.",
  );
  process.exitCode = 1;
});
