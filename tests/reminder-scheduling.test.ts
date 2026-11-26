import { describe, it, expect } from "vitest";
import { createECDH, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { eventDates, occurrence } from "../src/domains/reminders/schedule.ts";
import { validateDevice, pushConfig } from "../src/domains/reminders/push.ts";
import { remoteWebConfig } from "../src/app/web-auth.ts";
import type { EventData } from "../src/domains/agenda/types.ts";

describe("B2 scheduling and push boundaries", () => {
  it("keeps weekly wall time across DST and rejects an ambiguous occurrence", () => {
    const data: EventData = {
      title: "synthetic",
      dateExpression: "2026-10-25",
      time: "09:00",
      precision: "time",
      timeZone: "America/New_York",
      location: "",
      description: "",
      repeatFrequency: "weekly",
      repeatUntil: "2026-11-08",
    };
    expect(eventDates(data)).toHaveLength(3);
    expect(occurrence(data, "2026-10-25").startAt).toBe("2026-10-25T13:00:00.000Z");
    expect(occurrence(data, "2026-11-08").startAt).toBe("2026-11-08T14:00:00.000Z");
    expect(() => occurrence({ ...data, time: "01:30" }, "2026-11-01")).toThrow(/TIME_AMBIGUOUS/);
  });
  it("rejects private-network, credential-bearing and arbitrary push endpoints", () => {
    const e = createECDH("prime256v1");
    e.generateKeys();
    const keys = {
      p256dh: e.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    };
    for (const endpoint of [
      "http://127.0.0.1/x",
      "https://169.254.169.254/x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://user:pass@fcm.googleapis.com/x",
    ])
      expect(() => validateDevice({ endpoint, keys })).toThrow("INVALID_PUSH_SUBSCRIPTION");
    expect(
      validateDevice({ endpoint: "https://fcm.googleapis.com/fcm/send/synthetic", keys }).keys,
    ).toEqual(keys);
  });
  it("requires a complete matching VAPID pair and HTTPS for account login", () => {
    expect(pushConfig({})).toBeUndefined();
    expect(() => pushConfig({ PUSH_VAPID_PUBLIC_KEY: "invalid" })).toThrow(
      "INVALID_PUSH_CONFIGURATION",
    );
    expect(() => remoteWebConfig({ WEB_PUBLIC_ORIGIN: "http://example.com" })).toThrow(
      "INVALID_REMOTE_WEB_CONFIGURATION",
    );
    expect(remoteWebConfig({ WEB_PUBLIC_ORIGIN: "https://example.com" })).toEqual({
      origin: "https://example.com",
      hash: undefined,
      login: "silverlife",
      signup: false,
    });
    expect(
      remoteWebConfig({ WEB_PUBLIC_ORIGIN: "https://example.com", WEB_ALLOW_SIGNUP: "1" })?.signup,
    ).toBe(true);
    expect(remoteWebConfig({ WEB_ALLOW_SIGNUP: "1" })).toBeUndefined();
    expect(() =>
      remoteWebConfig({
        WEB_PUBLIC_ORIGIN: "https://example.com",
        WEB_AUTH_PASSWORD_HASH: "invalid",
      }),
    ).toThrow("INVALID_REMOTE_WEB_CONFIGURATION");
  });
  it("Service Worker ignores injected text and links and displays only a fixed private summary", async () => {
    const source = await readFile(new URL("../web/push-sw.js", import.meta.url), "utf8");
    const handlers = new Map<string, (event: unknown) => void>(),
      shown: unknown[] = [],
      opened: string[] = [];
    const self = {
      location: { origin: "https://silverlife.example" },
      addEventListener: (name: string, fn: (event: unknown) => void) => handlers.set(name, fn),
      registration: {
        showNotification: async (...args: unknown[]) => {
          shown.push(args);
        },
      },
      clients: {
        matchAll: async () => [],
        openWindow: async (url: string) => {
          opened.push(url);
        },
      },
    };
    vm.runInNewContext(source, { self, URL });
    let pending = Promise.resolve();
    const payload = {
      notificationId: "synthetic-notice",
      subscriptionId: "synthetic-device",
      title: "PRIVATE INJECTION",
      url: "https://evil.example",
    };
    handlers.get("push")!({
      data: { json: () => payload },
      waitUntil: (promise: Promise<void>) => (pending = promise),
    });
    await pending;
    expect(JSON.stringify(shown)).not.toContain("PRIVATE INJECTION");
    expect(JSON.stringify(shown)).toContain("您有一条日程提醒");
    handlers.get("notificationclick")!({
      notification: {
        close() {},
        data: { id: payload.notificationId, deviceId: payload.subscriptionId, url: payload.url },
      },
      waitUntil: (promise: Promise<void>) => (pending = promise),
    });
    await pending;
    expect(opened).toEqual(["/#notification=synthetic-notice&device=synthetic-device"]);
  });
});
