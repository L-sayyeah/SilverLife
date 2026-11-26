import { before, after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes, createECDH } from "node:crypto";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../../src/config/env.ts";
import { readTestDatabaseOptions } from "../../src/memory/persistence/config.ts";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { bindPersistentMemory, preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { ChatApplication } from "../../src/app/chat-application.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import { AgendaService } from "../../src/domains/agenda/service.ts";
import { ReminderService } from "../../src/domains/reminders/service.ts";
import { ReminderWorker } from "../../src/domains/reminders/worker.ts";
import type { PushSender } from "../../src/domains/reminders/push.ts";
import { WebAuth, passwordHash, provisionWebAccount } from "../../src/app/web-auth.ts";
import { createChatServer } from "../../src/app/chat-server.ts";
import path from "node:path";
import { request as httpRequest } from "node:http";
import { AgentRuntime } from "../../src/agent/runtime.ts";
import type { AgentTraceEvent } from "../../src/agent/trace.ts";
import type { LLMProvider } from "../../src/llm/provider.ts";
import { SilverLifeSession } from "../../src/app/session.ts";
import { WorkflowRegistry } from "../../src/workflow/registry.ts";
import { WorkflowHandoff } from "../../src/workflow/handoff.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { createSearchToolsTool } from "../../src/tools/discovery/search-tool.ts";
import { createAgendaTools, AGENDA_POLICY_RULES } from "../../src/tools/domain-tools/agenda.ts";
import { PolicyEngine } from "../../src/policy/engine.ts";

loadProjectEnv();
const options = readTestDatabaseOptions();
const owner = `b2_${randomUUID()}`,
  other = `b2_other_${randomUUID()}`;
let memory: Awaited<ReturnType<typeof preparePersistentMemory>>,
  app: ChatApplication,
  service: ReminderService,
  session: string;
let now = new Date("2026-10-23T08:00:00Z");
const clock = () => new Date(now);
const workers: ReminderWorker[] = [];
const worker = (sender?: PushSender) => {
  const w = new ReminderWorker(memory.db, { clock, owner, sender });
  workers.push(w);
  return w;
};
const device = () => {
  const key = createECDH("prime256v1");
  key.generateKeys();
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
    keys: {
      p256dh: key.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  };
};
const context = () => ({
  sessionId: session,
  requestId: randomUUID(),
  input: "2026-10-23 2026-10-25 2026-10-30 2026-11-06 下周日",
  referenceAt: clock().toISOString(),
  timeZone: "Asia/Shanghai",
});
async function draft(extra: Record<string, unknown> = {}) {
  return memory.agenda.createDraft(
    "createCalendarEvent",
    {
      title: "合成提醒测试",
      dateExpression: "2026-10-23",
      time: "16:05",
      reminderMinutesBefore: 0,
      ...extra,
    },
    context(),
  );
}
async function saved(extra: Record<string, unknown> = {}) {
  const d = await draft(extra);
  return app.confirmAgendaAction(d.id, d.version);
}
async function jobs() {
  return (
    await memory.db.query("SELECT * FROM reminder_jobs WHERE user_id=$1 ORDER BY due_at", [owner])
  ).rows;
}
before(async () => {
  const m = await preparePersistentMemory(options, owner);
  memory = { ...m, agenda: new AgendaService(m.db, owner, clock) };
  await memory.sessions.registerUser(other);
  session = (await memory.sessions.create(memory.principal, "B2 synthetic")).id;
  service = new ReminderService(memory.db, owner, clock);
  app = new ChatApplication({
    clock,
    memory: async () => memory,
    factory: prepareRuntimeFactory({ offline: true }),
  });
});
beforeEach(async () => {
  now = new Date("2026-10-23T08:00:00Z");
  await memory.db.query("DELETE FROM agenda_events WHERE user_id=$1", [owner]);
  await memory.db.query("DELETE FROM push_subscriptions WHERE user_id=ANY($1::text[])", [
    [owner, other],
  ]);
});
after(async () => {
  for (const w of workers) await w.stop();
  await app?.close();
  await memory?.close();
  const db = new PgMemoryDatabase(options);
  try {
    await db.query("DELETE FROM users WHERE id=ANY($1::text[])", [[owner, other]]);
  } finally {
    await db.close();
  }
});
test("confirmation atomically creates one plan and one reminder", async () => {
  const d = await draft({ reminderMinutesBefore: 2 });
  assert.equal((await jobs()).length, 0);
  await Promise.all([app.confirmAgendaAction(d.id, 1), app.confirmAgendaAction(d.id, 1)]);
  const j = await jobs();
  assert.equal(j.length, 1);
  assert.equal(j[0].due_at.toISOString(), "2026-10-23T08:03:00.000Z");
});
test("failure inserting the reminder rolls back the plan and receipt", async () => {
  const d = await draft();
  const failing = new Proxy(memory.db, {
    get(target, key) {
      if (key === "transaction")
        return (fn: Parameters<PgMemoryDatabase["transaction"]>[0]) =>
          target.transaction((tx) =>
            fn(
              new Proxy(tx, {
                get(t, k) {
                  if (k === "query")
                    return (sql: string, params: unknown[]) =>
                      sql.includes("INSERT INTO reminder_jobs")
                        ? Promise.reject(new Error("SYNTHETIC_INSERT_FAILURE"))
                        : t.query(sql, params);
                  return Reflect.get(t, k);
                },
              }),
            ),
          );
      return Reflect.get(target, key);
    },
  });
  await assert.rejects(
    new AgendaService(failing, owner, clock).commitAction(d.id, 1, d.toolName, d.args),
    /SYNTHETIC_INSERT_FAILURE/,
  );
  assert.equal((await jobs()).length, 0);
  assert.equal((await memory.agenda.getAction(d.id)).status, "pending");
  assert.equal((await memory.agenda.listEvents("2026-10-23", "2026-10-23")).items.length, 0);
});
test("missing time, past reminders and invalid offsets cannot be scheduled", async () => {
  await assert.rejects(draft({ time: "", reminderMinutesBefore: 0 }), /REMINDER_TIME_REQUIRED/);
  await assert.rejects(draft({ reminderMinutesBefore: 6 }), /REMINDER_TIME_IN_PAST/);
  await assert.rejects(draft({ reminderMinutesBefore: -1 }), /INVALID_REMINDER_OFFSET/);
  const d = await draft();
  now = new Date("2026-10-23T08:05:01Z");
  await assert.rejects(
    app.confirmAgendaAction(d.id, 1),
    /EVENT_TIME_IN_PAST|REMINDER_TIME_IN_PAST/,
  );
});
test("two workers compete without duplicate notifications; abandoned leases recover", async () => {
  await saved();
  now = new Date("2026-10-23T08:05:01Z");
  const a = worker(),
    b = worker();
  const [x, y] = await Promise.all([a.claimJobs(), b.claimJobs()]);
  assert.equal(x.length + y.length, 1);
  now = new Date("2026-10-23T08:06:32Z");
  await b.tick();
  await a.tick();
  assert.equal((await service.list()).items.length, 1);
  assert.equal((await jobs())[0].status, "notified");
});
test("cancel after claim prevents notification generation and cascades jobs", async () => {
  const e = await saved();
  now = new Date("2026-10-23T08:05:01Z");
  const w = worker(),
    claimed = await w.claimJobs();
  const d = await memory.agenda.createDraft(
    "deleteCalendarEvent",
    { id: e.result!.resourceId, expectedVersion: 1 },
    context(),
  );
  await app.confirmAgendaAction(d.id, 1);
  await w.processJob(claimed[0]!.id, owner);
  assert.equal((await service.list()).items.length, 0);
  assert.equal((await jobs()).length, 0);
});
test("rescheduling invalidates claimed jobs and creates the new version", async () => {
  const e = await saved();
  now = new Date("2026-10-23T08:05:01Z");
  const w = worker(),
    claimed = await w.claimJobs();
  const d = await memory.agenda.createDraft(
    "updateCalendarEvent",
    { id: e.result!.resourceId, expectedVersion: 1, time: "16:10" },
    context(),
  );
  await app.confirmAgendaAction(d.id, 1);
  await w.processJob(claimed[0]!.id, owner);
  assert.equal((await service.list()).items.length, 0);
  assert.deepEqual(
    (await jobs()).map((j) => [j.event_version, j.status]),
    [
      [1, "cancelled"],
      [2, "pending"],
    ],
  );
});
test("missed reminders remain visible but do not send stale push", async () => {
  await service.subscribe(device(), "合成浏览器");
  await saved();
  now = new Date("2026-10-23T08:21:00Z");
  let sends = 0;
  await worker(async () => {
    sends++;
  }).tick();
  assert.equal(sends, 0);
  assert.equal((await service.list()).items[0]!.status, "missed");
});
test("push timeout retries are bounded and reuse the notification identity", async () => {
  await service.subscribe(device(), "合成浏览器");
  await saved();
  now = new Date("2026-10-23T08:05:01Z");
  const ids: string[] = [];
  const w = worker(async (_d, payload) => {
    ids.push(payload.notificationId);
    throw new Error("SYNTHETIC_TIMEOUT");
  });
  for (let i = 0; i < 5; i++) {
    await w.tick();
    now = new Date(now.getTime() + 31_000);
  }
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 1);
  const n = (await service.list()).items[0]!;
  assert.equal(n.pushAccepted, 0);
  assert.equal(n.pushUnknown, 1);
});
test("invalid subscriptions are disabled; accepted push is not reported as displayed", async () => {
  await service.subscribe(device(), "失效设备");
  await saved();
  now = new Date("2026-10-23T08:05:01Z");
  await worker(async () => {
    throw Object.assign(new Error("synthetic"), { statusCode: 410 });
  }).tick();
  assert.equal((await service.devices())[0]!.active, false);
  await service.subscribe(device(), "有效设备");
  now = new Date("2026-10-23T08:00:00Z");
  await saved({ time: "16:06" });
  now = new Date("2026-10-23T08:06:01Z");
  await worker(async () => {}).tick();
  assert.ok((await service.list()).items.some((n) => n.pushAccepted === 1));
});
test("snooze is idempotent, owner scoped and invalidated by plan changes", async () => {
  await saved();
  now = new Date("2026-10-23T08:05:01Z");
  await worker().tick();
  const n = (await service.list()).items[0]!,
    request = randomUUID();
  const [a, b] = await Promise.all([
    service.snooze(n.id, 10, request),
    service.snooze(n.id, 10, request),
  ]);
  assert.equal(a.id, b.id);
  await assert.rejects(service.snooze(n.id, 20, request), /REQUEST_ID_REUSED/);
  const foreign = new ReminderService(memory.db, other, clock);
  await assert.rejects(foreign.read(n.id), /NOTIFICATION_NOT_FOUND/);
  await assert.rejects(foreign.snooze(n.id, 10, randomUUID()), /NOTIFICATION_NOT_FOUND/);
  const d = await memory.agenda.createDraft(
    "updateCalendarEvent",
    { id: n.eventId, expectedVersion: 1, time: "16:20" },
    context(),
  );
  await app.confirmAgendaAction(d.id, 1);
  await assert.rejects(service.snooze(n.id, 10, randomUUID()), /REMINDER_CANCELLED/);
});
test("daily and weekly recurrence have finite instances; single edits leave the remaining series", async () => {
  const e = await saved({
    dateExpression: "2026-10-25",
    time: "10:00",
    repeatFrequency: "daily",
    repeatUntil: "2026-10-30",
  });
  assert.equal((await jobs()).length, 6);
  await assert.rejects(
    memory.agenda.createDraft(
      "deleteCalendarEvent",
      { id: e.result!.resourceId, expectedVersion: 1 },
      context(),
    ),
    /REPEAT_SCOPE_REQUIRED/,
  );
  const edit = await memory.agenda.createDraft(
    "updateCalendarEvent",
    {
      id: e.result!.resourceId,
      expectedVersion: 1,
      scope: "occurrence",
      occurrenceDate: "2026-10-26",
      time: "11:00",
    },
    context(),
  );
  await app.confirmAgendaAction(edit.id, 1);
  const listed = await memory.agenda.listEvents("2026-10-25", "2026-10-30");
  assert.equal(listed.items.length, 6);
  assert.equal(
    listed.items.filter(
      (e) => e.data.dateExpression === "2026-10-26" && "time" in e.data && e.data.time === "11:00",
    ).length,
    1,
  );
  const weekly = await saved({
    dateExpression: "2026-10-23",
    repeatFrequency: "weekly",
    repeatUntil: "2026-11-06",
  });
  assert.equal((await jobs()).filter((j) => j.event_id === weekly.result!.resourceId).length, 3);
});
test("push credentials are bound to one owner and excluded from M5 exports", async () => {
  const d = device();
  await service.subscribe(d, "合成设备");
  await assert.rejects(
    new ReminderService(memory.db, other).subscribe(d, "other"),
    /PUSH_DEVICE_ALREADY_BOUND/,
  );
  const exported = await memory.exporter.exportMyData(memory.principal);
  assert.ok(exported.reminders?.devices.length);
  const text = JSON.stringify(exported);
  assert.equal(text.includes(d.endpoint), false);
  assert.equal(text.includes(d.keys.auth), false);
});
test("each device has one outbox receipt; cancellation before dispatch suppresses sending", async () => {
  await service.subscribe(device(), "first");
  await service.subscribe(device(), "second");
  const e = await saved();
  now = new Date("2026-10-23T08:05:01Z");
  let sends = 0;
  const w = worker(async () => {
    sends++;
  });
  for (const j of await w.claimJobs()) await w.processJob(j.id, owner);
  const d = await memory.agenda.createDraft(
    "updateCalendarEvent",
    { id: e.result!.resourceId, expectedVersion: 1, time: "16:20" },
    context(),
  );
  await app.confirmAgendaAction(d.id, 1);
  await w.deliver();
  assert.equal(sends, 0);
  now = new Date("2026-10-23T08:20:01Z");
  await w.tick();
  await w.tick();
  assert.equal(sends, 2);
  const n = (await service.list()).items.find((n) => n.status === "unread")!;
  assert.equal(n.pushAccepted, 2);
});
test("large repeated calendars paginate instances without duplicates or unbounded responses", async () => {
  const d = await memory.agenda.createDraft(
    "createCalendarEvent",
    {
      title: "bounded series",
      dateExpression: "2026-10-23",
      time: "16:05",
      repeatFrequency: "daily",
      repeatUntil: "2027-02-26",
    },
    { ...context(), input: "2026-10-23 到 2027-02-26" },
  );
  await app.confirmAgendaAction(d.id, 1);
  const first = await memory.agenda.listEvents("2026-10-23", "2027-02-26");
  assert.equal(first.items.length, 100);
  assert.ok(first.nextCursor);
  const second = await memory.agenda.listEvents("2026-10-23", "2027-02-26", first.nextCursor!);
  assert.equal(second.nextCursor, null);
  const dates = [...first.items, ...second.items].map((x) => x.data.dateExpression);
  assert.equal(dates.length, 127);
  assert.equal(new Set(dates).size, 127);
});
test("account deletion and retention cover new reminder, delivery and device records", async () => {
  const victim = `b2_purge_${randomUUID()}`,
    m = await preparePersistentMemory(options, victim);
  try {
    const s = await m.sessions.create(m.principal, "purge"),
      agenda = new AgendaService(m.db, victim, clock),
      r = new ReminderService(m.db, victim, clock);
    await r.subscribe(device(), "purge device");
    const d = await agenda.createDraft(
      "createCalendarEvent",
      { title: "purge", dateExpression: "2026-10-23", time: "16:05", reminderMinutesBefore: 0 },
      { ...context(), sessionId: s.id },
    );
    await agenda.commitAction(d.id, 1, d.toolName, d.args);
    now = new Date("2026-10-23T08:05:01Z");
    const w = new ReminderWorker(m.db, { clock, owner: victim, sender: async () => {} });
    await w.tick();
    await w.stop();
    const n = (await r.list()).items[0]!;
    await r.read(n.id);
    await m.db.query("UPDATE notifications SET created_at=now()-interval '100 days' WHERE id=$1", [
      n.id,
    ]);
    assert.equal(await m.maintenance.pruneNotifications(m.principal, 90), 1);
    const receipt = await m.maintenance.purgeMyAccount(m.principal);
    assert.equal(receipt.deletedReminderJobs, 1);
    assert.equal(receipt.deletedPushDevices, 1);
    assert.equal(receipt.deletedNotifications, 0);
    assert.equal(
      (await m.db.query("SELECT count(*)::int AS n FROM reminder_jobs WHERE user_id=$1", [victim]))
        .rows[0]!.n,
      0,
    );
  } finally {
    await m.db.query("DELETE FROM users WHERE id=$1", [victim]);
    await m.close();
  }
});
test("personal HTTPS deployment isolates browser credentials for the same owner", async () => {
  const hash = await passwordHash("synthetic-password-only"),
    credentials = { owner, hash, login: "synthetic" },
    auth = new WebAuth(async () => memory.db, credentials);
  await assert.rejects(auth.login("synthetic", "wrong"), /LOGIN_FAILED/);
  const login = await auth.login("synthetic", "synthetic-password-only");
  const otherDevice = await auth.login("synthetic", "synthetic-password-only");
  assert.ok(await new WebAuth(async () => memory.db, credentials).session(login.token));
  const a = new ChatApplication({
    factory: prepareRuntimeFactory({ offline: true }),
    memory: async () => ({ ...memory, close: async () => {} }),
  });
  const web = createChatServer({
      publicDir: path.join(path.dirname(PROJECT_ENV_PATH), "web"),
      remote: {
        origin: "https://silverlife.example",
        auth,
        appForUser: (id) => {
          assert.equal(id, owner);
          return a;
        },
        close: () => a.close(),
      },
    }),
    url = await web.listen(0);
  const request = (route: string, method = "GET", extra: Record<string, string> = {}) =>
    new Promise<{ status: number }>((resolve, reject) => {
      const r = httpRequest(
        url + route,
        {
          method,
          headers: {
            host: "silverlife.example",
            origin: "https://silverlife.example",
            "content-type": "application/json",
            ...extra,
          },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve({ status: response.statusCode! }));
        },
      );
      r.on("error", reject);
      r.end(method === "GET" ? undefined : "{}");
    });
  try {
    assert.equal((await request("/api/sessions")).status, 401);
    assert.equal((await request("/api/auth/signup", "POST")).status, 403);
    const cookie = `__Host-silverlife_session=${login.token}`;
    const otherCookie = `__Host-silverlife_session=${otherDevice.token}`;
    assert.equal((await request("/api/bootstrap", "GET", { cookie })).status, 200);
    assert.equal((await request("/api/sessions", "GET", { cookie: otherCookie })).status, 200);
    assert.equal(
      (await request("/api/sessions", "POST", { cookie, "x-silverlife-csrf": otherDevice.csrf }))
        .status,
      403,
    );
    assert.equal(
      (await request("/api/auth/logout", "POST", { cookie, "x-silverlife-csrf": login.csrf }))
        .status,
      200,
    );
    assert.equal((await request("/api/bootstrap", "GET", { cookie })).status, 401);
    assert.equal((await request("/api/sessions", "GET", { cookie: otherCookie })).status, 200);
  } finally {
    await web.close();
  }
  const renewed = await auth.login("synthetic", "synthetic-password-only");
  assert.equal(
    await new WebAuth(async () => memory.db, {
      ...credentials,
      hash: await passwordHash("changed-synthetic-password"),
    }).session(renewed.token),
    null,
  );
  for (let i = 0; i < 10; i++)
    await assert.rejects(auth.login("synthetic", "wrong"), /LOGIN_FAILED/);
  await assert.rejects(auth.login("synthetic", "synthetic-password-only"), /LOGIN_RATE_LIMITED/);
});
test("self-registered accounts chat concurrently and cannot access each other's web data", async () => {
  const names = [`alice-${randomUUID()}`, `bob-${randomUUID()}`] as const;
  const password = "synthetic-account-password";
  const auth = new WebAuth(async () => memory.db);
  const apps = new Map<string, ChatApplication>();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const factory = prepareRuntimeFactory({
    offline: true,
    provider: {
      async generate(messages) {
        if (++calls === 2) release();
        await waiting;
        return {
          type: "final",
          content: [...messages].reverse().find((m) => m.role === "user")!.content,
        };
      },
    },
  });
  const web = createChatServer({
    publicDir: path.join(path.dirname(PROJECT_ENV_PATH), "web"),
    remote: {
      origin: "https://silverlife.example",
      auth,
      signup: true,
      appForUser: (id) => {
        let a = apps.get(id);
        if (!a) {
          a = new ChatApplication({
            factory,
            sharedFactory: true,
            memory: async () => bindPersistentMemory(memory.db, id),
          });
          apps.set(id, a);
        }
        return a;
      },
      close: async () => {
        await Promise.all([...apps.values()].map((a) => a.close()));
        await (await factory).close();
      },
    },
  });
  const url = await web.listen(0);
  const request = (
    route: string,
    method = "GET",
    data?: object,
    credentials?: { cookie: string; csrf: string },
    origin = "https://silverlife.example",
  ) =>
    new Promise<{ status: number; text: string; cookie: string }>((resolve, reject) => {
      const r = httpRequest(
        url + route,
        {
          method,
          headers: {
            host: "silverlife.example",
            origin,
            "content-type": "application/json",
            ...(credentials ? { cookie: credentials.cookie } : {}),
            ...(credentials?.csrf ? { "x-silverlife-csrf": credentials.csrf } : {}),
          },
          signal: AbortSignal.timeout(10_000),
        },
        (res) => {
          res.setEncoding("utf8");
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              text,
              cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "",
            }),
          );
          res.on("error", reject);
        },
      );
      r.on("error", reject);
      r.end(data ? JSON.stringify(data) : undefined);
    });
  try {
    await memory.db.query("DELETE FROM web_signup_attempts");
    assert.deepEqual(JSON.parse((await request("/api/auth/config")).text), {
      required: true,
      signup: true,
    });
    assert.equal(
      (
        await request(
          "/api/auth/signup",
          "POST",
          { name: names[0], password },
          undefined,
          "https://other.example",
        )
      ).status,
      403,
    );
    assert.equal(
      (await request("/api/auth/signup", "POST", { name: names[0], password, userId: owner }))
        .status,
      400,
    );
    assert.equal(
      (await request("/api/auth/signup", "POST", { name: names[0], password: "short" })).status,
      400,
    );
    const signupAs = async (name: string) => {
      const login = await request("/api/auth/signup", "POST", { name, password });
      assert.equal(login.status, 201, login.text);
      const bootstrap = JSON.parse(
        (await request("/api/bootstrap", "GET", undefined, { cookie: login.cookie, csrf: "" }))
          .text,
      );
      assert.equal(bootstrap.loginName, name);
      return { cookie: login.cookie, csrf: bootstrap.csrf };
    };
    const [alice, bob] = await Promise.all([signupAs(names[0]), signupAs(names[1])]);
    const duplicate = await request("/api/auth/signup", "POST", {
      name: names[0].toUpperCase(),
      password,
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.cookie, "");
    const passwords = await memory.db.query<{ password_hash: string }>(
      "SELECT password_hash FROM web_accounts WHERE login_name=ANY($1::text[])",
      [names],
    );
    assert.equal(passwords.rowCount, 2);
    for (const row of passwords.rows)
      assert.match(row.password_hash, /^scrypt:[a-f0-9]+:[a-f0-9]+$/u);
    assert.notEqual(passwords.rows[0]!.password_hash, passwords.rows[1]!.password_hash);
    assert.equal(
      (await request("/api/auth/login", "POST", { name: names[0], password })).status,
      200,
    );
    assert.equal(
      (
        await request("/api/bootstrap", "GET", undefined, {
          cookie: bob.cookie,
          csrf: alice.csrf,
        })
      ).status,
      403,
    );
    const create = async (credentials: typeof alice, title: string, persistent: boolean) => {
      const result = await request(
        "/api/sessions",
        "POST",
        { title, persistent, consent: persistent },
        credentials,
      );
      assert.equal(result.status, 201);
      return JSON.parse(result.text).id as string;
    };
    const savedId = await create(alice, "Alice private saved", true);
    const tempId = await create(alice, "Alice private temporary", false);
    const bobId = await create(bob, "Bob private saved", true);
    const turns = await Promise.all(
      (
        [
          [alice, savedId, "Alice private turn"],
          [bob, bobId, "Bob private turn"],
        ] as const
      ).map(([credential, id, input]) =>
        request(
          `/api/sessions/${id}/chat`,
          "POST",
          {
            requestId: randomUUID(),
            input,
          },
          credential,
        ),
      ),
    );
    assert.match(turns[0]!.text, /Alice private turn/);
    assert.doesNotMatch(turns[0]!.text, /Bob private turn/);
    assert.match(turns[1]!.text, /Bob private turn/);
    assert.doesNotMatch(turns[1]!.text, /Alice private turn/);
    for (const id of [savedId, tempId]) {
      assert.equal(
        (await request(`/api/sessions/${id}/messages`, "GET", undefined, bob)).status,
        404,
      );
      assert.equal((await request(`/api/sessions/${id}`, "DELETE", undefined, bob)).status, 404);
    }
    assert.doesNotMatch(
      (await request("/api/sessions", "GET", undefined, bob)).text,
      /Alice private/,
    );
    const exportData = await request("/api/export", "GET", undefined, bob);
    assert.equal(exportData.status, 200);
    assert.match(exportData.text, /Bob private/);
    assert.doesNotMatch(exportData.text, /Alice private|scrypt:/);
    const preference = { category: "food", key: "taste", expectedVersion: 0, confirmed: true };
    assert.equal(
      (
        await request(
          "/api/profiles",
          "POST",
          { ...preference, text: "Alice private taste" },
          alice,
        )
      ).status,
      200,
    );
    assert.equal(
      (await request("/api/profiles", "POST", { ...preference, text: "Bob private taste" }, bob))
        .status,
      200,
    );
    const aliceProfiles = (await request("/api/profiles", "GET", undefined, alice)).text;
    assert.match(aliceProfiles, /Alice private taste/);
    assert.doesNotMatch(aliceProfiles, /Bob private taste/);
    await provisionWebAccount(memory.db, names[0], "changed-account-password", true);
    assert.equal((await request("/api/bootstrap", "GET", undefined, alice)).status, 401);
    assert.equal((await request("/api/bootstrap", "GET", undefined, bob)).status, 200);
    await memory.db.query("UPDATE web_signup_attempts SET attempts=20");
    assert.equal(
      (await request("/api/auth/signup", "POST", { name: `limited-${randomUUID()}`, password }))
        .status,
      429,
    );
  } finally {
    release();
    try {
      await web.close();
    } finally {
      await memory.db.query("DELETE FROM web_signup_attempts");
      await memory.db.query(
        "DELETE FROM users WHERE id IN (SELECT user_id FROM web_accounts WHERE login_name=ANY($1::text[]))",
        [names],
      );
    }
  }
});
test("M2 recovery exposes the previously used plan tool and accepts 今天晚上19点10分要复习功课", async () => {
  const s = await memory.sessions.create(memory.principal, "restart tool exposure"),
    events: AgentTraceEvent[] = [];
  const firstInput = "今天下午16点05分要散步",
    secondInput = "今天晚上19点10分要复习功课";
  const create = (input: string, requestId: string, initial: boolean) => {
    const ctx = { ...context(), sessionId: s.id, input, requestId },
      registry = new ToolRegistry();
    registry.register(createSearchToolsTool());
    for (const tool of createAgendaTools(
      async () => memory.agenda,
      () => ctx,
    ))
      registry.register(tool);
    const provider: LLMProvider = {
      async generate(messages) {
        if (messages.at(-1)?.role === "tool")
          return { type: "final", content: "请核对本条消息中的确认卡，确认后才保存。" };
        return {
          type: "tool_calls",
          calls: [
            {
              id: randomUUID(),
              name: "createCalendarEvent",
              argumentsJson: JSON.stringify({
                title: initial ? "散步" : "复习功课",
                dateExpression: "今天",
                time: initial ? "下午16点05分" : "晚上19点10分",
              }),
            },
          ],
        };
      },
    };
    const agent = new AgentRuntime(provider, registry, {
      policyEngine: new PolicyEngine([
        { toolName: "searchTools", effect: "read" },
        ...AGENDA_POLICY_RULES,
      ]),
      approvalHandler: async () => false,
      toolExposure: {
        discovery: {
          discover: async () => {
            throw new Error("SEARCH_MUST_NOT_BE_NEEDED");
          },
        },
        alwaysVisibleToolNames: initial ? ["createCalendarEvent"] : [],
        agenticSearch: { maxInitialTools: 0 },
      },
      deferredApproval: async (request) => {
        const a = await memory.agenda.createDraft(
          request.toolName,
          JSON.parse(request.argumentsJson),
          ctx,
        );
        return { actionId: a.id, version: a.version };
      },
      onEvent: (event) => events.push(event),
    });
    return new SilverLifeSession(agent, new WorkflowRegistry(), new WorkflowHandoff(), {
      id: s.id,
    });
  };
  const firstRequest = randomUUID();
  const timeContext = { referenceAt: clock().toISOString(), timeZone: "Asia/Shanghai" };
  const first = await memory
    .conversation(create(firstInput, firstRequest, true))
    .answer(memory.principal, s.id, firstRequest, firstInput, { timeContext });
  assert.equal(first.turn.status, "completed");
  events.length = 0;
  const secondRequest = randomUUID(),
    second = await memory
      .conversation(create(secondInput, secondRequest, false))
      .answer(memory.principal, s.id, secondRequest, secondInput, { timeContext });
  assert.equal(second.turn.status, "completed");
  assert.ok(
    events.some(
      (e) =>
        e.type === "tools_exposed" &&
        e.source === "initial" &&
        e.toolNames.includes("createCalendarEvent"),
    ),
  );
  assert.equal(events.filter((e) => e.type === "model_requested").length, 2);
  const card = (await app.agendaActions(s.id)).items.find((a) => a.requestId === secondRequest)!;
  assert.equal(card.preview.dateExpression, "2026-10-23");
  assert.equal("time" in card.preview && card.preview.time, "19:10");
  assert.equal(card.status, "pending");
  assert.equal((await memory.agenda.listEvents("2026-10-23", "2026-10-23")).items.length, 0);
  await app.confirmAgendaAction(card.id, 1);
  assert.equal((await memory.agenda.listEvents("2026-10-23", "2026-10-23")).items.length, 1);
});
