import { PgMemoryDatabase, type PgMemoryDatabaseOptions } from "../memory/persistence/database.ts";
import { PgSessionRepository } from "../memory/persistence/session-repository.ts";
import { PgConversationStore } from "../memory/persistence/conversation-store.ts";
import { PgAgentContextStore } from "../memory/persistence/context-store.ts";
import { PgUserProfileStore } from "../memory/profile/store.ts";
import { UserProfileContextService } from "../memory/profile/manager.ts";
import { PgCrossSessionMemoryRetriever } from "../memory/retrieval/retriever.ts";
import { CrossSessionMemoryService } from "../memory/retrieval/manager.ts";
import { RuntimeMemoryContextLoader } from "../memory/runtime-context.ts";
import { PersistentConversationService, type ConversationAgent } from "../memory/manager.ts";
import { PgMemoryExporter } from "../memory/reliability/export.ts";
import { PgMemoryMaintenance } from "../memory/reliability/maintenance.ts";
import { assertIdentity } from "../memory/persistence/types.ts";
import { migrateDomains } from "../domains/persistence/migrations.ts";
import { AgendaService } from "../domains/agenda/service.ts";
import { HealthRepository } from "../domains/health/repository.ts";

export async function preparePersistentMemory(options: PgMemoryDatabaseOptions, userId: string) {
  assertIdentity(userId, "USER_ID");
  const db = new PgMemoryDatabase(options);
  try {
    await db.migrate();
    await new PgSessionRepository(db).registerUser(userId);
    await migrateDomains(db);
    return bindPersistentMemory(db, userId, () => db.close());
  } catch (error) {
    await db.close();
    throw error;
  }
}

export function bindPersistentMemory(
  db: PgMemoryDatabase,
  userId: string,
  close: () => Promise<void> = async () => {},
) {
  assertIdentity(userId, "USER_ID");
  const principal = Object.freeze({ userId });
  const sessions = new PgSessionRepository(db);
  const conversations = new PgConversationStore(db, sessions);
  const contextStore = new PgAgentContextStore(db, sessions);
  const profiles = new PgUserProfileStore(db);
  const memory = new CrossSessionMemoryService(
    new UserProfileContextService(profiles),
    new PgCrossSessionMemoryRetriever(db, profiles),
  );
  const memoryContextLoader = new RuntimeMemoryContextLoader(memory);
  return {
    db,
    principal,
    sessions,
    conversations,
    contextStore,
    profiles,
    agenda: new AgendaService(db, userId),
    health: new HealthRepository(db, userId),
    memoryContextLoader,
    exporter: new PgMemoryExporter(db),
    maintenance: new PgMemoryMaintenance(db),
    conversation(agent: ConversationAgent) {
      return new PersistentConversationService(sessions, conversations, agent, {
        contextStore,
        memoryContextLoader,
      });
    },
    close,
  };
}
