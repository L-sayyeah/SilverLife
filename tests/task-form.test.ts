import { describe, it, expect } from "vitest";
import { validateTaskForm, needsTaskForm, taskFormArguments } from "../src/domains/task-form.ts";
import { tripForm } from "./helpers/task-form-fixture.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { createTaskFormTool } from "../src/tools/domain-tools/task-form.ts";
import { BusinessResultStore } from "../src/domains/results.ts";
import {
  InMemoryWorkflowCheckpointStore,
  type WorkflowCheckpoint,
} from "../src/memory/checkpoint.ts";
import { WorkflowRunner } from "../src/workflow/runner.ts";
import { createTaskInputWorkflow } from "../src/workflow/task-input.ts";

describe("compact task forms", () => {
  it("recovers the bound form from a ready checkpoint without the transient handoff", async () => {
    const results = new BusinessResultStore("form-recovery"),
      form = await results.put({ ...tripForm, kind: "task_form", missing: [] }, "request");
    let created: WorkflowCheckpoint | undefined,
      fail = true;
    class Store extends InMemoryWorkflowCheckpointStore {
      override async create(s: WorkflowCheckpoint) {
        created = s;
        await super.create(s);
      }
      override async compareAndSwap(
        ...args: Parameters<InMemoryWorkflowCheckpointStore["compareAndSwap"]>
      ) {
        if (fail) {
          fail = false;
          throw new Error("synthetic storage interruption before claim");
        }
        return super.compareAndSwap(...args);
      }
    }
    const store = new Store(),
      definition = createTaskInputWorkflow(results);
    await expect(
      new WorkflowRunner(definition, { checkpointStore: store }).run("collect trip fields", {
        sessionId: "form-recovery",
        inputResultId: form.id,
      }),
    ).rejects.toThrow();
    expect(created?.state).toMatchObject({ resultId: form.id });
    const recovered = await new WorkflowRunner(definition, { checkpointStore: store }).recoverById(
      created!.runId,
      created!.revision,
      { sessionId: "form-recovery" },
    );
    expect(recovered.status).toBe("waiting_for_input");
    expect(recovered.state.resultId).toBe(form.id);
    expect(recovered.usage.modelCalls).toBe(0);
  });
  it("does not issue a form for a complete task or one missing value", () => {
    const form = validateTaskForm(tripForm);
    expect(needsTaskForm(form)).toBe(true);
    for (const field of form.fields) field.value = field.options?.[0]?.value ?? "已知";
    expect(needsTaskForm(form)).toBe(false);
    form.fields[0]!.value = "";
    expect(needsTaskForm(form)).toBe(false);
  });
  it("rejects arbitrary actions, extra or duplicated fields and unbounded forms", () => {
    expect(() => validateTaskForm({ ...tripForm, target: "deleteNote" })).toThrow();
    expect(() =>
      validateTaskForm({ ...tripForm, fields: [...tripForm.fields, tripForm.fields[0]] }),
    ).toThrow();
    expect(() =>
      validateTaskForm({ ...tripForm, fields: [tripForm.fields[0], tripForm.fields[0]] }),
    ).toThrow();
    expect(() =>
      validateTaskForm({
        ...tripForm,
        fields: tripForm.fields.map((f, i) => (i ? f : { ...f, key: "approved" })),
      }),
    ).toThrow();
  });
  it("validates every option and missing value instead of letting submission inject a tool", () => {
    expect(() => taskFormArguments(tripForm, { origin: "西安北站" })).toThrow();
    expect(() =>
      taskFormArguments(tripForm, {
        origin: "A",
        destination: "B",
        mode: "flying",
        dateExpression: "明天",
      }),
    ).toThrow();
    expect(() => taskFormArguments(tripForm, { target: "deleteNote" })).toThrow();
    expect(
      taskFormArguments(tripForm, {
        origin: "A",
        destination: "B",
        mode: "transit",
        dateExpression: "明天",
        time: "09:00",
      }),
    ).toEqual({
      origin: "A",
      destination: "B",
      mode: "transit",
      dateExpression: "明天",
      time: "09:00",
    });
  });
  it("uses the Executor policy before publishing a form", async () => {
    let published = 0;
    const registry = new ToolRegistry();
    registry.register(
      createTaskFormTool(async () => {
        published++;
        return { resultId: "synthetic" };
      }),
    );
    const call = { id: "form", name: "requestTaskForm", argumentsJson: JSON.stringify(tripForm) };
    const denied = JSON.parse(
      (await new ToolExecutor(registry, { policyEngine: new PolicyEngine([]) }).execute(call))
        .content,
    );
    expect(denied.ok).toBe(false);
    expect(published).toBe(0);
    const allowed = JSON.parse(
      (
        await new ToolExecutor(registry, {
          policyEngine: new PolicyEngine([{ toolName: "requestTaskForm", effect: "read" }]),
        }).execute(call)
      ).content,
    );
    expect(allowed.ok).toBe(true);
    expect(published).toBe(1);
  });
});
