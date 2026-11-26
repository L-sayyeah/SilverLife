import { randomUUID } from "node:crypto";
import type { PgMemoryDatabaseOptions } from "../../src/memory/persistence/database.ts";
import { PgMemoryDatabase } from "../../src/memory/persistence/database.ts";
import { preparePersistentMemory } from "../../src/app/persistent-memory.ts";
import { prepareRuntimeFactory } from "../../src/app/runtime-factory.ts";
import { ChatApplication, type ChatEvent } from "../../src/app/chat-application.ts";
import type { AgentMessage } from "../../src/agent/types.ts";
import { AgendaService } from "../../src/domains/agenda/service.ts";
import { planningFixture } from "./planning-fixture.ts";
import { coreProvider } from "./core-provider.ts";
import type { LLMProvider } from "../../src/llm/provider.ts";
export async function coreHarness(
  config: PgMemoryDatabaseOptions,
  routing?: { provider: LLMProvider; timeoutMs?: number },
) {
  const owner = `b5_${randomUUID()}`,
    other = `b5_other_${randomUUID()}`,
    remote = planningFixture(),
    seen: AgentMessage[][] = [];
  let now = new Date("2026-10-24T06:00:00.000Z"),
    modelCalls = 0,
    memory: Awaited<ReturnType<typeof preparePersistentMemory>>,
    app: ChatApplication;
  const clock = () => new Date(now);
  async function open() {
    memory = await preparePersistentMemory(config, owner);
    memory.agenda = new AgendaService(memory.db, owner, clock);
    app = new ChatApplication({
      memory: async () => memory,
      clock,
      factory: prepareRuntimeFactory({
        offline: true,
        demoReminders: false,
        mcpSetup: remote.setup,
        ...(routing
          ? {
              semanticRouting: true,
              routingProvider: routing.provider,
              routingTimeoutMs: routing.timeoutMs,
            }
          : {}),
        provider: {
          generate: (...args) => {
            modelCalls++;
            seen.push(structuredClone(args[0]));
            return coreProvider.generate(...args);
          },
        },
      }),
    });
  }
  await open();
  await memory!.sessions.registerUser(other);
  return {
    owner,
    other,
    remote,
    seen,
    clock,
    get app() {
      return app;
    },
    get memory() {
      return memory;
    },
    get modelCalls() {
      return modelCalls;
    },
    advance(value: string) {
      now = new Date(value);
    },
    async session() {
      return (await app.createSession({ persistent: true, consent: true })).id;
    },
    async chat(
      session: string,
      input: string,
      options: Partial<Parameters<ChatApplication["chat"]>[1]> = {},
    ) {
      const events: ChatEvent[] = [];
      await app.chat(session, { input, requestId: randomUUID(), ...options }, (e) =>
        events.push(e),
      );
      const done = events.find((e): e is Extract<ChatEvent, { type: "done" }> => e.type === "done");
      if (!done) throw new Error("CORE_CHAT_NOT_COMPLETED");
      return { events, done };
    },
    async pending(session: string, name: string) {
      const r = (await app.agendaActions(session)).items.find(
        (a) => a.status === "pending" && a.toolName === name,
      );
      if (!r) throw new Error("CORE_PENDING_ACTION_MISSING");
      return r;
    },
    async latest(session: string, kind: string) {
      const r = (await app.businessResults(session)).items.filter((r) => r.kind === kind).at(-1);
      if (!r) throw new Error("CORE_BUSINESS_RESULT_MISSING");
      return app.businessResult(session, r.id);
    },
    async restart() {
      await app.close();
      await open();
    },
    async close() {
      await app.close();
      const db = new PgMemoryDatabase(config);
      try {
        await db.query("DELETE FROM users WHERE id=ANY($1::text[])", [[owner, other]]);
      } finally {
        await db.close();
      }
    },
  };
}
