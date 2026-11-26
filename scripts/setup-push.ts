import webpush from "web-push";
import { loadProjectEnv } from "../src/config/env.ts";
import { pushConfig } from "../src/domains/reminders/push.ts";
import { writeEnv } from "./lib/env-write.ts";
loadProjectEnv();
try {
  if (process.env.PUSH_VAPID_PUBLIC_KEY || process.env.PUSH_VAPID_PRIVATE_KEY) {
    if (!pushConfig()) throw new Error();
    console.log("[Push] Existing VAPID configuration retained.");
  } else {
    const subject = process.env.PUSH_VAPID_SUBJECT?.trim();
    if (!subject) throw new Error();
    const keys = webpush.generateVAPIDKeys();
    pushConfig({
      PUSH_VAPID_PUBLIC_KEY: keys.publicKey,
      PUSH_VAPID_PRIVATE_KEY: keys.privateKey,
      PUSH_VAPID_SUBJECT: subject,
    });
    await writeEnv({
      PUSH_VAPID_PUBLIC_KEY: keys.publicKey,
      PUSH_VAPID_PRIVATE_KEY: keys.privateKey,
      PUSH_VAPID_SUBJECT: subject,
    });
    console.log(
      "[Push] VAPID keys saved to project .env. Restart Web and Worker. Keys are not printed.",
    );
  }
} catch {
  console.error(
    "[Push] Setup failed. Set PUSH_VAPID_SUBJECT to your mailto: contact first; existing key pairs must be valid and complete.",
  );
  process.exitCode = 1;
}
