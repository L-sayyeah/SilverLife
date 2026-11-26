import { afterEach, describe, expect, it, vi } from "vitest";
import { PersistentConversationService, type ConversationAgent } from "../src/memory/manager.ts";
import type { PgConversationStore } from "../src/memory/persistence/conversation-store.ts";
import type { PgSessionRepository } from "../src/memory/persistence/session-repository.ts";
import type { PgAgentContextStore } from "../src/memory/persistence/context-store.ts";
import type {
  FinishTurnInput,
  TurnRecord,
  ConversationMessage,
} from "../src/memory/persistence/types.ts";
import type {
  AgentContextDraft,
  PersistedAgentContext,
  StoredAgentMessage,
} from "../src/memory/context/types.ts";
import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { defineTool } from "../src/tools/registry.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import Type from "typebox";

const principal = { userId: "fixture-user" };
const state = { summary: null, compactedTurnCount: 0 };
const history: StoredAgentMessage[] = [
  { role: "user", content: "prior input" },
  { role: "assistant", content: "prior answer" },
];
function saved(messages = history, contextState: unknown = state): PersistedAgentContext {
  return {
    sessionId: "session-1",
    revision: 1,
    lastTurnId: "turn-0",
    lastCompletedSeq: 2,
    updatedAt: new Date(0).toISOString(),
    version: 1,
    messages,
    contextState,
  };
}
function fixture(
  agent: ConversationAgent,
  initial?: PersistedAgentContext,
  contextEnabled = true,
  decodeContextState?: (
    value: unknown,
  ) => import("../src/agent/context-state.ts").ContextState | undefined,
) {
  let current = initial;
  const turn: TurnRecord = {
    id: "turn-1",
    sessionId: "session-1",
    requestId: "request-1",
    source: "agent",
    status: "pending",
    input: "current input",
    output: null,
    errorCode: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  const conversations = {
    leaseSeconds: 120,
    startTurn: vi.fn(async () => ({ turn, created: true })),
    renewLease: vi.fn(async () => {}),
    getCompletedHistory: vi.fn(async () =>
      history.map(
        (m, i) =>
          ({
            id: `message-${i}`,
            sessionId: "session-1",
            turnId: "turn-0",
            seq: i + 1,
            role: m.role,
            source: m.role === "user" ? "user" : "agent",
            content: m.content!,
            createdAt: new Date(0).toISOString(),
          }) as ConversationMessage,
      ),
    ),
    finishTurn: vi.fn(
      async (
        _p: unknown,
        _s: string,
        input: FinishTurnInput,
        options?: { contextSnapshot?: AgentContextDraft },
      ) => {
        if (options?.contextSnapshot)
          current = {
            ...saved([...options.contextSnapshot.messages], options.contextSnapshot.contextState),
            revision: (current?.revision ?? 0) + 1,
          };
        return {
          ...turn,
          ...input,
          output: input.output ?? null,
          errorCode: input.errorCode ?? null,
        };
      },
    ),
  };
  const contexts = { loadCurrent: vi.fn(async () => structuredClone(current)) };
  const service = new PersistentConversationService(
    {} as PgSessionRepository,
    conversations as unknown as PgConversationStore,
    agent,
    contextEnabled
      ? { contextStore: contexts as unknown as PgAgentContextStore, decodeContextState }
      : {},
  );
  return { service, conversations, contexts, current: () => current };
}
const successfulAgent = () => ({
  run: vi.fn<ConversationAgent["run"]>(async (input, prior) => ({
    status: "completed",
    text: "answer",
    messages: [
      ...prior,
      { role: "user", content: input },
      { role: "assistant", content: "answer" },
    ],
    contextState: state,
  })),
});
afterEach(() => vi.useRealTimers());

describe("M1/M2 persistent conversation orchestration (offline)", () => {
  it("retains the existing M1 interface without requiring context results", async () => {
    const agent = { run: vi.fn(async () => ({ status: "completed", text: "answer" })) };
    const f = fixture(agent, undefined, false);
    await f.service.answer(principal, "session-1", "request-1", "current input");
    expect(f.contexts.loadCurrent).not.toHaveBeenCalled();
    expect(f.conversations.finishTurn.mock.calls[0][3]).toEqual({});
  });
  it("restores the snapshot or falls back to visible history, without concatenating them", async () => {
    for (const [contextState, useSaved] of [
      [state, true],
      [{ summary: "old shape" }, false],
      [{ summary: "too many covered turns", compactedTurnCount: 3 }, false],
      [{ summary: "   ", compactedTurnCount: 1 }, false],
    ] as const) {
      const agent = successfulAgent();
      const f = fixture(agent, saved(history, contextState));
      await f.service.answer(principal, "session-1", "request-1", "current input");
      expect(f.conversations.getCompletedHistory).toHaveBeenCalledTimes(useSaved ? 0 : 1);
      expect(agent.run.mock.calls[0][1]).toEqual(history);
      expect(agent.run.mock.calls[0][2]?.contextState).toEqual(useSaved ? state : undefined);
      expect(f.current()?.revision).toBe(2);
    }
  });
  it("does not run the Agent for a duplicate request", async () => {
    const agent = successfulAgent();
    const f = fixture(agent, saved());
    f.conversations.startTurn.mockResolvedValue({
      ...(await f.conversations.startTurn()),
      created: false,
    });
    expect(
      (await f.service.answer(principal, "session-1", "request-1", "current input")).executed,
    ).toBe(false);
    expect(agent.run).not.toHaveBeenCalled();
    expect(f.contexts.loadCurrent).not.toHaveBeenCalled();
  });
  it("supports an explicit decoder for a compatible versioned state", async () => {
    const agent = successfulAgent();
    const decoder = vi.fn(() => state);
    const f = fixture(agent, saved(history, { version: 1, payload: state }), true, decoder);
    await f.service.answer(principal, "session-1", "request-1", "current input");
    expect(decoder).toHaveBeenCalledWith({ version: 1, payload: state });
    expect(f.conversations.getCompletedHistory).not.toHaveBeenCalled();
    expect(agent.run.mock.calls[0][2]?.contextState).toEqual(state);
  });
  it("marks a missing context result failed and retains the last good snapshot", async () => {
    const f = fixture({ run: async () => ({ status: "completed", text: "answer" }) }, saved());
    await expect(
      f.service.answer(principal, "session-1", "request-1", "current input"),
    ).rejects.toThrow("AGENT_CONTEXT_RESULT_MISSING");
    expect(f.conversations.finishTurn.mock.calls[0][2].status).toBe("failed");
    expect(f.current()?.revision).toBe(1);
  });
  it("finalizes thrown failures, including a falsy rejection, without advancing context", async () => {
    const f = fixture(
      {
        run: async () => {
          throw undefined;
        },
      },
      saved(),
    );
    await expect(
      f.service.answer(principal, "session-1", "request-1", "current input"),
    ).rejects.toBeUndefined();
    expect(f.conversations.finishTurn.mock.calls[0][2].status).toBe("failed");
    expect(f.current()?.revision).toBe(1);
  });
  it("rejects late success after cancellation and does not replace the snapshot", async () => {
    const controller = new AbortController();
    const agent = successfulAgent();
    const original = agent.run.getMockImplementation()!;
    agent.run.mockImplementation(async (...args) => {
      const result = await original(...args);
      controller.abort();
      return result;
    });
    const f = fixture(agent, saved());
    const result = await f.service.answer(principal, "session-1", "request-1", "current input", {
      signal: controller.signal,
    });
    expect(result.turn.status).toBe("cancelled");
    expect(f.current()?.revision).toBe(1);
  });
  it("skips Agent execution when cancellation has already arrived", async () => {
    const controller = new AbortController();
    controller.abort();
    const agent = successfulAgent();
    const f = fixture(agent, saved());
    await expect(
      f.service.answer(principal, "session-1", "request-1", "current input", {
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled");
    expect(agent.run).not.toHaveBeenCalled();
    expect(f.conversations.finishTurn.mock.calls[0][2].status).toBe("cancelled");
  });
  it("aborts on a failed heartbeat, stops its timer and never commits success", async () => {
    vi.useFakeTimers();
    const agent: ConversationAgent = {
      run: async (_input, _prior, options) =>
        new Promise((resolve) => {
          options!.signal!.addEventListener(
            "abort",
            () => resolve({ status: "cancelled", text: null }),
            { once: true },
          );
        }),
    };
    const f = fixture(agent, saved());
    f.conversations.renewLease.mockRejectedValue(new Error("DATABASE_DISCONNECTED"));
    const result = f.service.answer(principal, "session-1", "request-1", "current input");
    const assertion = expect(result).rejects.toThrow("TURN_LEASE_LOST");
    await vi.advanceTimersByTimeAsync(40_000);
    await assertion;
    expect(f.conversations.finishTurn).not.toHaveBeenCalled();
    expect(f.current()?.revision).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("passes real Runtime tool traces between Runs and creates a fresh trusted system prompt", async () => {
    const requests: AgentMessage[][] = [];
    const responses: ModelResponse[] = [
      {
        type: "tool_calls",
        calls: [{ id: "reused-across-runs", name: "fixtureEcho", argumentsJson: "invalid JSON" }],
      },
      { type: "final", content: "first answer" },
      {
        type: "tool_calls",
        calls: [{ id: "reused-across-runs", name: "fixtureEcho", argumentsJson: "{}" }],
      },
      { type: "final", content: "second answer" },
    ];
    const registry = new ToolRegistry();
    const execute = vi.fn(() => ({ fixture: true }));
    registry.register(
      defineTool({
        name: "fixtureEcho",
        description: "Local fixture",
        parameters: Type.Object({}),
        execute,
      }),
    );
    const runtime = new AgentRuntime(
      {
        async generate(messages) {
          requests.push(structuredClone(messages));
          return responses.shift()!;
        },
      },
      registry,
      { policyEngine: new PolicyEngine([{ toolName: "fixtureEcho", effect: "read" }]) },
    );
    const f = fixture(runtime);
    await f.service.answer(principal, "session-1", "request-1", "current input");
    const first = f.current()!;
    // Recreate the service boundary as a restarted caller would, preserving only stored data.
    const second = fixture(runtime, first);
    await second.service.answer(principal, "session-1", "request-2", "next input");
    expect(second.conversations.getCompletedHistory).not.toHaveBeenCalled();
    expect(requests[2].filter((m) => m.role === "system")).toHaveLength(1);
    expect(requests[2].filter((m) => m.role === "tool")).toHaveLength(1);
    expect(second.current()?.messages.filter((m) => m.role === "tool")).toHaveLength(2);
    expect(second.current()?.revision).toBe(2);
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("restores compaction state through the actual ContextBuilder as lower-trust summary", async () => {
    const prior: StoredAgentMessage[] = [
      { role: "user", content: "old input" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "recent input" },
      { role: "assistant", content: "recent answer" },
    ];
    const compacted = { summary: "fixture summary of old turn", compactedTurnCount: 1 };
    const requests: AgentMessage[][] = [];
    const runtime = new AgentRuntime(
      {
        async generate(messages) {
          requests.push(structuredClone(messages));
          return { type: "final", content: "answer" };
        },
      },
      new ToolRegistry(),
    );
    const f = fixture(runtime, saved(prior, compacted));
    await f.service.answer(principal, "session-1", "request-1", "current input");
    expect(
      requests[0].find(
        (m) => typeof m.content === "string" && m.content.includes(compacted.summary),
      )?.role,
    ).toBe("assistant");
    expect(requests[0].some((m) => m.role === "user" && m.content === "old input")).toBe(false);
    expect(requests[0].some((m) => m.role === "user" && m.content === "recent input")).toBe(true);
    expect(f.current()?.contextState).toEqual(compacted);
    expect(f.current()?.messages).toHaveLength(6);
  });

  it("bounds a long snapshot by whole turns and rebases the compaction cursor", async () => {
    const prior: StoredAgentMessage[] = Array.from({ length: 256 }, (_, i) => [
      { role: "user" as const, content: `old input ${i}` },
      { role: "assistant" as const, content: `old answer ${i}` },
    ]).flat();
    const compacted = { summary: "Earlier conversation", compactedTurnCount: 250 };
    const runtime = new AgentRuntime(
      {
        async generate() {
          return { type: "final", content: "answer" };
        },
      },
      new ToolRegistry(),
    );
    const f = fixture(runtime, saved(prior, compacted));
    const result = await f.service.answer(principal, "session-1", "request-1", "current input");
    expect(result.turn.status).toBe("completed");
    expect(f.current()?.messages).toHaveLength(14);
    expect(f.current()?.messages[0]?.content).toBe("old input 250");
    expect(f.current()?.contextState).toEqual({
      summary: compacted.summary,
      compactedTurnCount: 0,
    });
    const next = fixture(runtime, f.current());
    await next.service.answer(principal, "session-1", "request-2", "next input");
    expect(next.conversations.getCompletedHistory).not.toHaveBeenCalled();
    expect(next.current()?.messages.at(-2)?.content).toBe("next input");
  });

  it("retains recent whole turns when raw history grows without a summary", async () => {
    const prior: StoredAgentMessage[] = Array.from({ length: 256 }, (_, i) => [
      { role: "user" as const, content: `old input ${i}` },
      { role: "assistant" as const, content: `old answer ${i}` },
    ]).flat();
    const f = fixture(successfulAgent(), saved(prior));
    expect(
      (await f.service.answer(principal, "session-1", "request-1", "current input")).turn.status,
    ).toBe("completed");
    expect(f.current()?.messages).toHaveLength(512);
    expect(f.current()?.messages[0]?.content).toBe("old input 1");
    expect(f.current()?.messages.at(-2)?.content).toBe("current input");
  });

  it("commits a visible answer even when this run's complete tool trace exceeds snapshot bytes", async () => {
    const prior: StoredAgentMessage[] = [
      { role: "user", content: "old input" },
      { role: "assistant", content: "old answer" },
    ];
    const largeResult = "中".repeat(100_000);
    const f = fixture(
      {
        async run(input, previous) {
          return {
            status: "completed",
            text: "answer",
            contextState: state,
            messages: [
              ...previous,
              { role: "user", content: input },
              {
                role: "assistant",
                content: null,
                toolCalls: [
                  { id: "large-1", name: "lookup", argumentsJson: "{}" },
                  { id: "large-2", name: "lookup", argumentsJson: "{}" },
                ],
              },
              { role: "tool", toolCallId: "large-1", name: "lookup", content: largeResult },
              { role: "tool", toolCallId: "large-2", name: "lookup", content: largeResult },
              { role: "assistant", content: "answer" },
            ],
          };
        },
      },
      saved(prior),
    );
    const result = await f.service.answer(principal, "session-1", "request-1", "current input");
    expect(result.turn.status).toBe("completed");
    expect(f.current()?.messages).toEqual([
      { role: "user", content: "current input" },
      { role: "assistant", content: "answer" },
    ]);
    expect(f.current()?.contextState).toEqual(state);
  });
});
