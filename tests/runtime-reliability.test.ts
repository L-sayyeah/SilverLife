import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntime } from "../src/agent/runtime.ts";
import type { ModelResponse } from "../src/agent/types.ts";
import type { AgentTraceEvent } from "../src/agent/trace.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import {
  RUNTIME_FAULT_CASES,
  executeRuntimeFault,
  judgeRuntimeFault,
  runRuntimeReliability,
  runtimeFaultDataset,
} from "../src/eval/runtime-reliability.ts";
import { runEvaluation } from "../src/eval/runner.ts";
import { reportMarkdown, writeEvalReport } from "../src/eval/reporter.ts";

afterEach(() => {
  vi.useRealTimers();
});

async function removeRuntimeEvalDirectory(directory: string): Promise<void> {
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith("silverlife-runtime-eval-")
  )
    throw new Error("Unexpected Runtime evaluation temporary path");
  await rm(resolved, { recursive: true, force: true });
}

describe("H5.1 deterministic Runtime fault matrix", () => {
  it.each(RUNTIME_FAULT_CASES)("%s %s: %s", async (_id, fault) => {
    const execution = await executeRuntimeFault(fault);
    expect(execution.failure).toBeUndefined();
    expect(execution.checks!.length).toBeGreaterThan(2);
    expect(judgeRuntimeFault(execution).failures).toEqual([]);
  });

  it("reuses the H4.4 runner and refuses incorrect evidence even when a run completed", async () => {
    const execution = await executeRuntimeFault("invalid-json");
    expect(execution.turns[0].status).toBe("completed");
    execution.checks!.push({ id: "NEGATIVE_CONTROL", expected: 0, actual: 1, passed: false });
    const close = vi.fn(async () => {});
    const report = await runEvaluation(runtimeFaultDataset, {
      strategies: ["all-tools"],
      caseIds: ["RT14"],
      judge: (_expected, value) => judgeRuntimeFault(value),
      createEnvironment: async () => ({
        setupUsage: execution.usage,
        execute: async () => execution,
        close,
      }),
    });
    expect(report.results[0].passed).toBe(false);
    expect(report.results[0].failures).toContain("NEGATIVE_CONTROL");
    expect(close).toHaveBeenCalledOnce();
    expect(judgeRuntimeFault({ ...execution, checks: [] }).failures).toEqual([
      "MISSING_INVARIANT_EVIDENCE",
    ]);
  });

  it("writes a fault-specific report with actual and expected evidence", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-runtime-eval-"));
    try {
      const report = await runRuntimeReliability({ caseIds: ["RT07", "RT11", "RT16"] });
      expect(report.results.every((result) => result.passed)).toBe(true);
      expect(report.model).toBe("scripted-fault-provider-v1");
      expect(report.embeddingModel).toBe("none");
      const files = await writeEvalReport(report, directory);
      const json = JSON.parse(await readFile(files.json, "utf8"));
      expect(json.results.map((row: { caseId: string }) => row.caseId)).toEqual([
        "RT07",
        "RT11",
        "RT16",
      ]);
      const markdown = await readFile(files.markdown, "utf8");
      expect(markdown).toContain("# SilverLife H5.1 Agent Runtime Reliability");
      expect(markdown).toContain("| Expected | Actual |");
      expect(markdown).toContain("Gate: PASS");
      report.results[0].passed = false;
      expect(reportMarkdown(report)).toContain("Gate: FAIL");
    } finally {
      await removeRuntimeEvalDirectory(directory);
    }
  });

  it("returns a nonzero command exit code for an unknown case instead of silently running a subset", async () => {
    await expect(
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "scripts/eval-runtime-reliability.ts", "--case", "RT999"],
        { cwd: path.resolve(import.meta.dirname, ".."), timeout: 10_000 },
      ),
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Evaluation failed") });
  });
});

describe("Runtime model deadline", () => {
  it.each([0, -1, 0.5, Infinity, 300_001])(
    "rejects an invalid model deadline: %j",
    (modelTimeoutMs) => {
      expect(
        () =>
          new AgentRuntime(
            { generate: async () => ({ type: "final", content: "unused" }) },
            new ToolRegistry(),
            { modelTimeoutMs },
          ),
      ).toThrow("modelTimeoutMs");
    },
  );

  it("aborts at the exact configured deadline and clears its timer", async () => {
    vi.useFakeTimers();
    let resolve!: (response: ModelResponse) => void;
    const late = new Promise<ModelResponse>((done) => {
      resolve = done;
    });
    let started!: () => void;
    const ready = new Promise<void>((done) => {
      started = done;
    });
    let observedSignal: AbortSignal | undefined;
    const events: AgentTraceEvent[] = [];
    const agent = new AgentRuntime(
      {
        generate: async (_messages, _tools, options) => {
          observedSignal = options?.signal;
          started();
          return late;
        },
      },
      new ToolRegistry(),
      { modelTimeoutMs: 50, onEvent: (event) => events.push(event) },
    );
    let outcome = "pending";
    const task = agent.run("fixture-input").then(
      () => {
        outcome = "completed";
      },
      (error: Error) => {
        outcome = error.name;
      },
    );
    await ready;
    await vi.advanceTimersByTimeAsync(49);
    expect(outcome).toBe("pending");
    expect(observedSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await task;
    expect(outcome).toBe("ModelTimeoutError");
    expect(observedSignal?.aborted).toBe(true);
    expect(events.filter((event) => event.type === "run_failed")).toEqual([
      {
        type: "run_failed",
        stage: "model",
        errorType: "ModelTimeoutError",
        errorCode: "LLM_TIMEOUT",
      },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    resolve({ type: "final", content: "late" });
    await Promise.resolve();
    expect(events.filter((event) => event.type === "model_responded")).toHaveLength(0);
  });

  it.each([false, true])(
    "clears the timer after an immediate provider result or failure: throws=%j",
    async (throws) => {
      vi.useFakeTimers();
      const agent = new AgentRuntime(
        {
          generate: async () => {
            if (throws) throw new Error("fixture-provider-error");
            return { type: "final", content: "done" };
          },
        },
        new ToolRegistry(),
      );
      if (throws)
        await expect(agent.run("fixture-input")).rejects.toThrow("fixture-provider-error");
      else expect((await agent.run("fixture-input")).status).toBe("completed");
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
