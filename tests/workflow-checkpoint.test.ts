import { describe, expect, it } from "vitest";
import Type from "typebox";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";
import { WorkflowRunner } from "../src/workflow/runner.ts";
import type { WorkflowDefinition } from "../src/workflow/types.ts";
import { InMemoryWorkflowCheckpointStore, validateCheckpoint } from "../src/memory/checkpoint.ts";
import { jsonClone } from "../src/memory/json.ts";

function fixture() {
  const store = new InMemoryWorkflowCheckpointStore();
  const effects = { queries: 0, resumes: 0 };
  const definition: WorkflowDefinition<{ queries: number }, string> = {
    id: "checkpoint-demo",
    initialStep: "query",
    stateSchema: Type.Object(
      { queries: Type.Integer({ minimum: 0 }) },
      { additionalProperties: false },
    ),
    outputSchema: Type.String(),
    createInitialState: () => ({ queries: 0 }),
    steps: [
      {
        id: "query",
        run() {
          effects.queries++;
          return { kind: "wait", resumeAt: "finish", prompt: "继续？", state: { queries: 1 } };
        },
      },
      {
        id: "finish",
        async run({ state, runId, revision }) {
          // 在任何业务动作之前，已原子占有该 revision。
          expect(await store.load(runId)).toMatchObject({ status: "running", revision });
          effects.resumes++;
          return { kind: "complete", state, output: "done" };
        },
      },
    ],
  };
  const runner = () => new WorkflowRunner(definition, { checkpointStore: store });
  return { store, definition, runner, effects };
}

describe("Serializable Workflow Checkpoints", () => {
  it("rebuilds a runner from a JSON snapshot without replaying the preceding node", async () => {
    const f = fixture();
    const waiting = await f
      .runner()
      .run("start", { sessionId: "owner", taskId: "task", parentRunId: "parent" });
    const serialized = JSON.stringify(waiting);
    expect(serialized).not.toMatch(/resume|Provider|AbortSignal/);
    expect(await f.store.listWaiting("other")).toEqual([]);
    // 模拟跨边界传输；新 Store 与新 Runner 中没有旧闭包。
    const restoredStore = new InMemoryWorkflowCheckpointStore();
    await restoredStore.create(validateCheckpoint(JSON.parse(serialized)));
    const restoredDefinition = {
      ...f.definition,
      steps: [
        f.definition.steps[0],
        {
          id: "finish",
          run: () => ({ kind: "complete" as const, state: { queries: 1 }, output: "restored" }),
        },
      ],
    };
    const result = await new WorkflowRunner(restoredDefinition, {
      checkpointStore: restoredStore,
    }).resumeById(waiting.runId, waiting.revision, "yes", { sessionId: "owner" });
    expect(result).toMatchObject({
      runId: waiting.runId,
      taskId: "task",
      parentRunId: "parent",
      status: "completed",
      output: "restored",
      state: { queries: 1 },
    });
    expect(f.effects.queries).toBe(1);
    expect(await restoredStore.listWaiting("owner")).toEqual([]);
  });

  it("lets only one of two runner instances claim a waiting revision before execution", async () => {
    const f = fixture();
    const waiting = await f.runner().run("start", { sessionId: "owner" });
    const outcomes = await Promise.allSettled(
      [f.runner(), f.runner()].map((runner) =>
        runner.resumeById(waiting.runId, waiting.revision, "continue", { sessionId: "owner" }),
      ),
    );
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(f.effects).toEqual({ queries: 1, resumes: 1 });
    await expect(f.runner().resumeById(waiting.runId, waiting.revision, "again")).rejects.toThrow(
      /conflict|consumed/,
    );
    const terminal = (await f.store.load(waiting.runId))!;
    await expect(f.runner().resumeById(terminal.runId, terminal.revision, "again")).rejects.toThrow(
      "not waiting",
    );
  });

  it("rejects foreign sessions, unknown workflows, versions and unknown run IDs", async () => {
    const f = fixture();
    const waiting = await f.runner().run("start", { sessionId: "owner" });
    await expect(
      f.runner().resumeById(waiting.runId, waiting.revision, "yes", { sessionId: "intruder" }),
    ).rejects.toThrow("another session");
    const other = new WorkflowRunner(
      { ...f.definition, id: "different" },
      { checkpointStore: f.store },
    );
    await expect(other.resumeById(waiting.runId, waiting.revision, "yes")).rejects.toThrow(
      "does not match",
    );
    expect(() => validateCheckpoint({ ...waiting, version: 2 })).toThrow("version");
    await expect(f.runner().resumeById("missing", 0, "yes")).rejects.toThrow("not found");
    expect(f.effects.resumes).toBe(0);
  });

  it("uses stored state even when a caller supplies a forged snapshot", async () => {
    const f = fixture();
    const waiting = await f.runner().run("start");
    const result = await f.runner().resume({ ...waiting, state: { queries: 999 } }, "yes");
    expect(result.state).toEqual({ queries: 1 });
    const stored = (await f.store.load(waiting.runId))!;
    (stored.state as { queries: number }).queries = 888;
    expect((await f.store.load(waiting.runId))!.state).toEqual({ queries: 1 });
  });

  it("cancels a waiting checkpoint durably within the store", async () => {
    const f = fixture();
    const waiting = await f.runner().run("start", { sessionId: "owner" });
    const cancelled = await f
      .runner()
      .cancel(waiting.runId, waiting.revision, { sessionId: "owner" });
    expect(cancelled.status).toBe("cancelled");
    expect(await f.store.listWaiting("owner")).toEqual([]);
    await expect(f.runner().resumeById(cancelled.runId, cancelled.revision, "yes")).rejects.toThrow(
      "not waiting",
    );
    expect(f.effects.resumes).toBe(0);
  });

  it.each([
    undefined,
    NaN,
    Infinity,
    BigInt(1),
    () => {},
    new AbortController().signal,
    new Date(),
  ])("rejects non-JSON checkpoint data %#", (value) => {
    expect(() => jsonClone({ value })).toThrow();
  });

  it("rejects cycles, invalid state and invalid terminal output", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => jsonClone(circular)).toThrow("Circular");
    const f = fixture();
    const waiting = await f.runner().run("start");
    await expect(f.runner().resume({ ...waiting, state: { queries: -1 } }, "yes")).rejects.toThrow(
      "schema",
    );
    const invalid = new WorkflowRunner({
      ...f.definition,
      steps: [
        {
          id: "query",
          run: () => ({ kind: "complete", state: { queries: 0 }, output: 5 as unknown as string }),
        },
      ],
    });
    expect((await invalid.run("start")).error?.code).toBe("WORKFLOW_OUTPUT_INVALID");
  });

  it("refuses CAS revision and ownership changes, and oversized records", async () => {
    const f = fixture();
    const waiting = await f.runner().run("start", { sessionId: "owner" });
    const { prompt: _prompt, ...base } = waiting;
    void _prompt;
    expect(
      await f.store.compareAndSwap(waiting.runId, waiting.revision, {
        ...base,
        status: "running",
        revision: waiting.revision + 2,
      }),
    ).toBe(false);
    expect(
      await f.store.compareAndSwap(waiting.runId, waiting.revision, {
        ...base,
        status: "running",
        sessionId: "intruder",
        startContext: { ...base.startContext, sessionId: "intruder" },
        revision: waiting.revision + 1,
      }),
    ).toBe(false);
    const large = { ...waiting, runId: "large-record", state: "示".repeat(100_000) };
    await f.store.create(large);
    expect(await f.store.load(large.runId)).toEqual(large);
    await expect(
      f.store.create({
        ...waiting,
        runId: "oversize",
        state: "x".repeat(DEFAULT_CONTENT_LIMITS.workflowCheckpointBytes),
      }),
    ).rejects.toThrow("bytes");
  });
});
