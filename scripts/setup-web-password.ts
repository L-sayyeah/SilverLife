import { passwordHash, provisionWebAccount, remoteWebConfig } from "../src/app/web-auth.ts";
import { writeEnv } from "./lib/env-write.ts";
import { loadProjectEnv } from "../src/config/env.ts";
import { migrateDomains } from "../src/domains/persistence/migrations.ts";
import {
  readMemoryDatabaseOptions,
  readTestDatabaseOptions,
} from "../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../src/memory/persistence/database.ts";

// Read the password from the calling process before loading the project's configuration.
const password = process.env.WEB_SETUP_PASSWORD;
let db: PgMemoryDatabase | undefined;
try {
  if (!password) throw new Error("PASSWORD_REQUIRES_12_TO_256_CHARACTERS");
  const [action, name, ...extra] = process.argv.slice(2);
  if (action === undefined) {
    await writeEnv({ WEB_AUTH_PASSWORD_HASH: await passwordHash(password) });
    console.log("[Web auth] Password hash saved to .env. Clear WEB_SETUP_PASSWORD.");
  } else {
    if ((action !== "create" && action !== "reset") || !name || extra.length)
      throw new Error("WEB_ACCOUNT_USAGE");
    loadProjectEnv();
    const remote = remoteWebConfig();
    db = new PgMemoryDatabase(
      process.env.WEB_TEST_DATABASE === "1"
        ? readTestDatabaseOptions()
        : readMemoryDatabaseOptions(),
    );
    await db.migrate();
    await migrateDomains(db);
    await provisionWebAccount(
      db,
      name,
      password,
      action === "reset",
      remote?.hash ? remote.login : undefined,
    );
    console.log(action === "reset" ? "WEB_ACCOUNT_PASSWORD_RESET" : "WEB_ACCOUNT_CREATED");
  }
} catch (error) {
  const code = error instanceof Error ? error.message : "";
  console.error(
    /^(?:WEB_(?:ACCOUNT_(?:USAGE|EXISTS|NOT_FOUND)|LOGIN_NAME_RESERVED)|INVALID_WEB_LOGIN_NAME|PASSWORD_REQUIRES_12_TO_256_CHARACTERS)$/u.test(
      code,
    )
      ? code
      : "WEB_ACCOUNT_OPERATION_FAILED",
  );
  process.exitCode = 1;
} finally {
  await db?.close();
}
