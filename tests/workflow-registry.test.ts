import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { WorkflowRegistry } from "../src/workflow/registry.ts";
import { createWorkflowRegistration } from "../src/workflow/adapter.ts";
import { WorkflowHandoff } from "../src/workflow/handoff.ts";
import { createStartWorkflowTool } from "../src/workflow/tool.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import Type from "typebox";

function createRegistry() {
  const registry = new WorkflowRegistry();
  registry.register(
    createWorkflowRegistration<{ count: number }, number>(
      {
        id: "counter",
        stateSchema: Type.Object({ count: Type.Number() }),
        outputSchema: Type.Number(),
        initialStep: "count",
        createInitialState: () => ({ count: 0 }),
        steps: [
          {
            id: "count",
            run: ({ state }) => ({ kind: "complete", state, output: state.count + 1 }),
          },
        ],
      },
      {
        checkpointStore: registry.checkpoints,
        description: "计数测试流程",
        renderOutput: (output) => `count=${output}`,
      },
    ),
  );
  registry.register(
    createWorkflowRegistration<{ words: string[] }, { words: string[] }>(
      {
        id: "words",
        stateSchema: Type.Object({ words: Type.Array(Type.String()) }),
        outputSchema: Type.Object({ words: Type.Array(Type.String()) }),
        initialStep: "collect",
        createInitialState: () => ({ words: [] }),
        steps: [
          {
            id: "collect",
            run({ state, input }) {
              if (input !== "finish")
                return { kind: "wait", resumeAt: "collect", prompt: "请补充", state };
              return { kind: "complete", state, output: { words: ["done"] } };
            },
          },
        ],
      },
      {
        checkpointStore: registry.checkpoints,
        description: "另一种状态与输出类型",
        renderOutput: (output) => output.words.join(","),
      },
    ),
  );
  return registry;
}

describe("WorkflowRegistry and adapter", () => {
  it("registers different state and output types behind a common boundary", async () => {
    const registry = createRegistry();
    expect(registry.list().map((entry) => entry.id)).toEqual(["counter", "words"]);
    expect(await registry.get("counter")!.start("start")).toMatchObject({
      status: "completed",
      text: "count=1",
    });
    expect(await registry.get("words")!.start("finish")).toMatchObject({
      status: "completed",
      text: "done",
    });
    expect(registry.get("missing")).toBeUndefined();
    const list = registry.list();
    list[0].description = "changed";
    expect(registry.list()[0].description).toBe("计数测试流程");
    expect(() => registry.register(registry.get("counter")!)).toThrow("Duplicate Workflow");
  });

  it.each(["../secret", "UpperCase", "", "x".repeat(65)])(
    "rejects invalid workflow ID %j",
    (id) => {
      const registry = createRegistry();
      expect(() => registry.register({ ...registry.get("counter")!, id })).toThrow(
        "Invalid Workflow ID",
      );
    },
  );

  it("requires a description", () => {
    const registry = createRegistry();
    expect(() =>
      registry.register({ ...registry.get("counter")!, id: "empty", description: " " }),
    ).toThrow("description is required");
  });

  it("consumes each waiting continuation once, including concurrent attempts", async () => {
    const registry = createRegistry();
    const waiting = await registry.get("words")!.start("start");
    if (waiting.status !== "waiting_for_input") throw new Error("Expected wait");
    const resume = () => registry.get("words")!.resume(waiting.runId, waiting.revision, "finish");
    const pending = resume();
    await expect(resume()).rejects.toThrow(/conflict|already consumed/);
    const completed = await pending;
    expect(completed).toMatchObject({ status: "completed", text: "done", runId: waiting.runId });
    expect(completed.revision).toBeGreaterThan(waiting.revision);
    await expect(resume()).rejects.toThrow("already consumed");
  });

  it("a resumed wait receives a fresh continuation", async () => {
    const registration = createRegistry().get("words")!;
    const waiting = await registration.start("start");
    if (waiting.status !== "waiting_for_input") throw new Error("Expected wait");
    const next = await registration.resume(waiting.runId, waiting.revision, "still waiting");
    if (next.status !== "waiting_for_input") throw new Error("Expected another wait");
    expect(await registration.resume(next.runId, next.revision, "finish")).toMatchObject({
      status: "completed",
      runId: waiting.runId,
    });
  });
});

describe("WorkflowHandoff and startWorkflow", () => {
  it("deduplicates the same ID and preserves the first request on conflict", () => {
    const handoff = new WorkflowHandoff();
    expect(handoff.request("counter")).toBe("queued");
    expect(handoff.request("counter")).toBe("already_queued");
    expect(handoff.request("words")).toBe("conflict");
    expect(handoff.take()).toBe("counter");
    expect(handoff.take()).toBeNull();
    handoff.request("words");
    handoff.clear();
    expect(handoff.take()).toBeNull();
  });

  it("only queues registered and currently allowed workflows", async () => {
    const workflows = createRegistry();
    const handoff = new WorkflowHandoff();
    const tools = new ToolRegistry();
    let allowCounter = true;
    const tool = createStartWorkflowTool(workflows, handoff, {
      isAllowed: (id) => id === "counter" && allowCounter,
    });
    expect(tool.description).toContain("counter");
    expect(tool.description).not.toContain("words");
    tools.register(tool);
    const executor = new ToolExecutor(tools, {
      policyEngine: new PolicyEngine([{ toolName: "startWorkflow", effect: "read" }]),
    });
    const call = async (workflowId: string, extra = {}) =>
      JSON.parse(
        (
          await executor.execute({
            id: "start",
            name: "startWorkflow",
            argumentsJson: JSON.stringify({ workflowId, ...extra }),
          })
        ).content,
      );

    expect((await call("missing")).data.code).toBe("WORKFLOW_NOT_FOUND");
    expect((await call("words")).data.code).toBe("WORKFLOW_FORBIDDEN");
    expect(handoff.take()).toBeNull();
    expect((await call("counter", { approved: true })).error.code).toBe("INVALID_ARGUMENTS");
    expect((await call("../../secret")).error.code).toBe("INVALID_ARGUMENTS");
    expect((await call(fileURLToPath(new URL("../package.json", import.meta.url)))).ok).toBe(false);
    expect((await call("counter")).data.status).toBe("queued");
    expect((await call("counter")).data.status).toBe("already_queued");
    expect(handoff.take()).toBe("counter");
    allowCounter = false;
    expect((await call("counter")).data.code).toBe("WORKFLOW_FORBIDDEN");
    expect(handoff.take()).toBeNull();
  });

  it("does not run a workflow inside the tool and remains subject to Policy", async () => {
    const workflows = new WorkflowRegistry();
    let starts = 0;
    workflows.register({
      id: "test",
      description: "test",
      async resume() {
        throw new Error("not waiting");
      },
      async cancel() {
        throw new Error("not waiting");
      },
      async start() {
        starts++;
        return { status: "completed", text: "done", runId: "test-run", revision: 1 };
      },
    });
    const handoff = new WorkflowHandoff();
    const tools = new ToolRegistry();
    tools.register(createStartWorkflowTool(workflows, handoff));
    const executor = new ToolExecutor(tools);
    const result = await executor.execute({
      id: "denied",
      name: "startWorkflow",
      argumentsJson: '{"workflowId":"test"}',
    });
    expect(JSON.parse(result.content).error.code).toBe("POLICY_UNDECLARED_TOOL");
    expect(starts).toBe(0);
    expect(handoff.take()).toBeNull();
  });
});
