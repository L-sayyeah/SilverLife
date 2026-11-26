import { setTimeout } from "node:timers/promises";
import { loadProjectEnv } from "../config/env.ts";
import {
  readMemoryDatabaseOptions,
  readTestDatabaseOptions,
} from "../memory/persistence/config.ts";
import { PgMemoryDatabase } from "../memory/persistence/database.ts";
import { migrateDomains } from "../domains/persistence/migrations.ts";
import { ReminderWorker } from "../domains/reminders/worker.ts";
import { createPushSender, pushConfig } from "../domains/reminders/push.ts";

loadProjectEnv();
const db = new PgMemoryDatabase(
  process.env.WEB_TEST_DATABASE === "1" ? readTestDatabaseOptions() : readMemoryDatabaseOptions(),
);
const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => abort.abort());
let worker: ReminderWorker | undefined;
try {
  await db.migrate();
  await migrateDomains(db);
  const config = pushConfig();
  worker = new ReminderWorker(db, {
    sender: config ? createPushSender(config) : undefined,
    owner: process.env.REMINDERS_OWNER_ID?.trim() || undefined,
  });
  console.log(
    `[Reminders] Worker started; in-app notifications enabled; browser push ${config ? "configured" : "not configured"}.`,
  );
  while (!abort.signal.aborted) {
    try {
      await worker.tick();
    } catch {
      console.error("[Reminders] SCAN_FAILED; will retry from stored leases.");
    }
    try {
      await setTimeout(15000, undefined, { signal: abort.signal });
    } catch {
      break;
    }
  }
} catch {
  console.error("[Reminders] Startup failed; check database and push configuration.");
  process.exitCode = 1;
} finally {
  await worker?.stop().catch(() => undefined);
  await db.close();
}
