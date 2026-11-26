import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../src/config/env.ts";
import { readTestDatabaseOptions } from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";
import { PgSessionRepository } from "../src/memory/persistence/session-repository.ts";
import { PgConversationStore } from "../src/memory/persistence/conversation-store.ts";
import { PgUserProfileStore } from "../src/memory/profile/store.ts";
import { PgMemoryMaintenance } from "../src/memory/reliability/maintenance.ts";
import { PgMemoryExporter } from "../src/memory/reliability/export.ts";
import { PgMemoryIntegrityInspector } from "../src/memory/reliability/integrity.ts";

async function main() {
  loadProjectEnv();
  const db = new PgMemoryDatabase(readTestDatabaseOptions());
  const principal = { userId: `m5_smoke_${randomUUID()}` };
  let registered = false;
  try {
    await db.migrate();
    const sessions = new PgSessionRepository(db);
    await sessions.registerUser(principal.userId);
    registered = true;
    const session = await sessions.create(principal, "Synthetic M5 session");
    const turns = new PgConversationStore(db, sessions);
    await turns.startTurn(principal, session.id, { requestId: "smoke", input: "Synthetic input" });
    await turns.finishTurn(principal, session.id, {
      requestId: "smoke",
      status: "completed",
      output: "Synthetic reply",
    });
    await new PgUserProfileStore(db).put(principal, {
      category: "food",
      key: "taste",
      text: "Synthetic mild preference",
      expectedVersion: 0,
      source: { kind: "user_direct" },
    });
    const data = await new PgMemoryExporter(db).exportMyData(principal);
    if (data.messages.length !== 2 || data.profiles.length !== 1)
      throw new Error("M5_EXPORT_FAILED");
    const report = await new PgMemoryIntegrityInspector(db).inspect();
    if (!report.healthy) throw new Error("M5_INTEGRITY_FAILED");
    const receipt = await new PgMemoryMaintenance(db).purgeMyAccount(principal);
    if (receipt.deletedMessages !== 2 || receipt.deletedProfiles !== 1)
      throw new Error("M5_PURGE_FAILED");
    registered = false;
    console.log(
      "[Memory] M5 user export, metadata integrity and account cascade deletion passed (schema v4)",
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
    "[Memory] M5 smoke failed; check test database configuration, permissions and connectivity.",
  );
  process.exitCode = 1;
});
