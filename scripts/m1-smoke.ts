import { PgMemoryDatabase } from "../src/memory/persistence/database.js";
import { PgSessionRepository } from "../src/memory/persistence/session-repository.js";
import { PgConversationStore } from "../src/memory/persistence/conversation-store.js";
import { PersistentConversationService } from "../src/memory/manager.js";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";

async function main() {
  loadProjectEnv();
  const db = new PgMemoryDatabase(readMemoryDatabaseOptions());
  const principal = { userId: `m1_smoke_${randomUUID()}` };
  let registered = false;
  try {
    await db.migrate();
    const sessions = new PgSessionRepository(db);
    const conversations = new PgConversationStore(db, sessions);

    // Demo ONLY: real userId must come from trusted authentication/CLI identity.
    await sessions.registerUser(principal.userId);
    registered = true;
    const session = await sessions.create(principal, "PostgreSQL M1 演示");
    const service = new PersistentConversationService(sessions, conversations, {
      async run(input, previousMessages) {
        return {
          status: "completed",
          text: `收到：${input}；之前消息数=${previousMessages.length}`,
        };
      },
    });
    const requestId = randomUUID();
    const first = await service.answer(principal, session.id, requestId, "你好");
    const duplicate = await service.answer(principal, session.id, requestId, "你好");
    const messages = await conversations.listMessages(principal, session.id);
    if (!first.executed || duplicate.executed || messages.items.length !== 2)
      throw new Error("M1_SMOKE_CONTRACT_FAILED");
    console.log("[Memory] Conversation persistence and request idempotency passed");
  } finally {
    try {
      if (registered) await db.query("DELETE FROM users WHERE id=$1", [principal.userId]);
    } finally {
      await db.close();
    }
  }
}
main().catch(() => {
  console.error(
    "[Memory] M1 smoke failed; check configuration, migration permissions and database connectivity.",
  );
  process.exitCode = 1;
});
