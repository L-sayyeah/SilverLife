import { createECDH, ECDH } from "node:crypto";
import webpush from "web-push";
import { AgendaError } from "../agenda/types.ts";

export interface PushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}
export interface PushDevice {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}
export type PushSender = (
  device: PushDevice,
  payload: { notificationId: string; subscriptionId: string },
  ttl: number,
) => Promise<void>;
export function pushConfig(env: NodeJS.ProcessEnv = process.env): PushConfig | undefined {
  const publicKey = env.PUSH_VAPID_PUBLIC_KEY?.trim(),
    privateKey = env.PUSH_VAPID_PRIVATE_KEY?.trim(),
    subject = env.PUSH_VAPID_SUBJECT?.trim();
  if (!publicKey && !privateKey && !subject) return;
  try {
    if (
      !publicKey ||
      !privateKey ||
      !subject ||
      !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject)
    )
      throw new Error();
    const key = createECDH("prime256v1");
    key.setPrivateKey(Buffer.from(privateKey, "base64url"));
    if (key.getPublicKey().toString("base64url") !== publicKey) throw new Error();
    return { publicKey, privateKey, subject };
  } catch {
    throw new Error("INVALID_PUSH_CONFIGURATION");
  }
}
export function validateDevice(value: unknown): PushDevice {
  const v = value as PushDevice;
  try {
    const u = new URL(v.endpoint);
    const hosts = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
    if (
      v.endpoint.length > 4096 ||
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.hash ||
      (u.port && u.port !== "443") ||
      !(
        hosts.includes(u.hostname) ||
        u.hostname.endsWith(".notify.windows.com") ||
        u.hostname.endsWith(".push.services.mozilla.com")
      )
    )
      throw new Error();
    for (const [name, size] of [
      ["p256dh", 65],
      ["auth", 16],
    ] as const) {
      const key = v.keys[name];
      if (
        typeof key !== "string" ||
        !/^[A-Za-z0-9_-]+$/.test(key) ||
        Buffer.from(key, "base64url").length !== size
      )
        throw new Error();
    }
    if (Buffer.from(v.keys.p256dh, "base64url")[0] !== 4) throw new Error();
    ECDH.convertKey(Buffer.from(v.keys.p256dh, "base64url"), "prime256v1");
    return { endpoint: v.endpoint, keys: { p256dh: v.keys.p256dh, auth: v.keys.auth } };
  } catch {
    throw new AgendaError("INVALID_PUSH_SUBSCRIPTION");
  }
}
export function createPushSender(config: PushConfig): PushSender {
  return async (device, payload, ttl) => {
    validateDevice(device);
    await webpush.sendNotification(device, JSON.stringify(payload), {
      vapidDetails: {
        subject: config.subject,
        publicKey: config.publicKey,
        privateKey: config.privateKey,
      },
      TTL: Math.max(1, Math.min(900, ttl)),
      timeout: 10_000,
      urgency: "normal",
    });
  };
}
