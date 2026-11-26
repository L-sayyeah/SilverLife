import { describe, expect, it } from "vitest";

import { AgentRunStateMachine, type RunState } from "../src/agent/run-state.ts";

describe("AgentRunStateMachine", () => {
  it("tracks a model call, a tool batch, and a final answer", () => {
    const observed: RunState[] = [];
    const run = new AgentRunStateMachine((state) => observed.push(state));

    expect(run.snapshot).toEqual({
      phase: "ready",
      modelCalls: 0,
      toolCalls: 0,
      pendingToolCalls: 0,
    });

    run.startModelCall();
    run.startToolBatch(2);
    run.finishToolCall();
    run.finishToolCall();
    run.startModelCall();
    run.complete();

    expect(observed.map((state) => state.phase)).toEqual([
      "calling_model",
      "executing_tools",
      "executing_tools",
      "ready",
      "calling_model",
      "completed",
    ]);
    expect(run.snapshot).toMatchObject({
      phase: "completed",
      modelCalls: 2,
      toolCalls: 2,
      pendingToolCalls: 0,
    });
    expect(observed[1].pendingToolCalls).toBe(2);
    expect(observed[2].pendingToolCalls).toBe(1);
  });

  it("rejects invalid transitions and tool batch sizes without changing state", () => {
    const run = new AgentRunStateMachine();

    expect(() => run.complete()).toThrow("Invalid state transition");
    expect(run.snapshot.phase).toBe("ready");

    run.startModelCall();

    for (const count of [0, -1, 1.5, Number.NaN]) {
      expect(() => run.startToolBatch(count)).toThrow("Invalid tool batch size");
    }

    expect(run.snapshot).toMatchObject({
      phase: "calling_model",
      modelCalls: 1,
      toolCalls: 0,
      pendingToolCalls: 0,
    });
    expect(() => run.finishToolCall()).toThrow("Invalid state transition");
  });

  it.each([
    { reason: "max_model_calls" as const, from: "calling_model" as const },
    { reason: "max_tool_calls" as const, from: "ready" as const },
    { reason: "max_tool_result_chars" as const, from: "calling_model" as const },
  ])("records $reason when stopping from $from", ({ reason, from }) => {
    const run = new AgentRunStateMachine();

    if (from === "calling_model") {
      run.startModelCall();
    }

    run.stop(reason);

    expect(run.snapshot).toMatchObject({ phase: "stopped", stopReason: reason });
    expect(() => run.startModelCall()).toThrow("Invalid state transition");
    expect(() => run.stop(reason)).toThrow("Invalid state transition");
  });

  it.each([
    { stage: "model" as const, from: "calling_model" as const },
    { stage: "protocol" as const, from: "ready" as const },
    { stage: "tool" as const, from: "executing_tools" as const },
  ])("records $stage failure from $from", ({ stage, from }) => {
    const run = new AgentRunStateMachine();

    if (from !== "ready") {
      run.startModelCall();
    }

    if (from === "executing_tools") {
      run.startToolBatch(1);
      expect(() => run.stop("max_tool_calls")).toThrow(
        "Only cancellation can stop an active tool batch",
      );
    }

    run.fail(stage);

    expect(run.snapshot).toMatchObject({ phase: "failed", failureStage: stage });
    expect(() => run.finishToolCall()).toThrow("Invalid state transition");
    expect(() => run.fail(stage)).toThrow("Invalid state transition");
  });

  it("cancels an active tool batch and clears pending calls", () => {
    const run = new AgentRunStateMachine();
    run.startModelCall();
    run.startToolBatch(2);
    run.finishToolCall();

    run.stop("cancelled");

    expect(run.snapshot).toMatchObject({
      phase: "stopped",
      stopReason: "cancelled",
      toolCalls: 1,
      pendingToolCalls: 0,
    });
  });

  it("keeps snapshots separate and ignores observer errors", () => {
    const run = new AgentRunStateMachine(() => {
      throw new Error("Observer failed");
    });

    const snapshot = run.snapshot as RunState;
    snapshot.phase = "failed";

    expect(() => run.startModelCall()).not.toThrow();
    expect(run.snapshot.phase).toBe("calling_model");
    expect(run.snapshot.modelCalls).toBe(1);
  });
});
