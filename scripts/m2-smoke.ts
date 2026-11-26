import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../src/memory/persistence/conversation-store.ts";
import { PgAgentContextStore } from "../src/memory/persistence/context-store.ts";
import { PersistentConversationService } from "../src/memory/manager.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

async function main() {
  loadProjectEnv();
  const options = readMemoryDatabaseOptions();
  const db = new PgMemoryDatabase(options);
  const principal = { userId: `m2_smoke_${randomUUID()}` };
  let registered = false;
  try {
    await db.migrate();
    const sessions = new PgSessionRepository(db);
    const conversations = new PgConversationStore(db, sessions);
    const contextStore = new PgAgentContextStore(db, sessions);
    await sessions.registerUser(principal.userId);
    registered = true;
    const session = await sessions.create(principal, "M2 synthetic context check");
    const runtime = () =>
      new AgentRuntime(
        {
          async generate() {
            return { type: "final", content: "Synthetic response" };
          },
        },
        new ToolRegistry(),
      );
    const service = new PersistentConversationService(sessions, conversations, runtime(), {
      contextStore,
    });
    await service.answer(principal, session.id, randomUUID(), "Synthetic first input");

    // A fresh Pool, repository, ContextStore and Runtime must read the committed snapshot.
    const secondDb = new PgMemoryDatabase(options);
    try {
      const secondSessions = new PgSessionRepository(secondDb);
      const secondContext = new PgAgentContextStore(secondDb, secondSessions);
      const restored = await secondContext.loadCurrent(principal, session.id);
      if (restored?.revision !== 1 || restored.messages.length !== 2)
        throw new Error("M2_RESTORE_FAILED");
      const secondService = new PersistentConversationService(
        secondSessions,
        new PgConversationStore(secondDb, secondSessions),
        runtime(),
        { contextStore: secondContext },
      );
      const requestId = randomUUID();
      await secondService.answer(principal, session.id, requestId, "Synthetic second input");
      const duplicate = await secondService.answer(
        principal,
        session.id,
        requestId,
        "Synthetic second input",
      );
      const next = await secondContext.loadCurrent(principal, session.id);
      if (duplicate.executed || next?.revision !== 2 || next.messages.length !== 4)
        throw new Error("M2_CONTEXT_CONTRACT_FAILED");
    } finally {
      await secondDb.close();
    }
    console.log("[Memory] M2 context restore, atomic commit and request idempotency passed");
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
    "[Memory] M2 smoke failed; check configuration, schema permissions and database connectivity.",
  );
  process.exitCode = 1;
});
