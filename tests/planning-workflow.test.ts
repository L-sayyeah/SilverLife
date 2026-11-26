import { describe, it, expect, vi } from "vitest";
import Type from "typebox";
import { WorkflowRunner } from "../src/workflow/runner.ts";
import {
  createTripPlanningWorkflow,
  createMealPlanningWorkflow,
} from "../src/workflow/planning.ts";
import { InMemoryWorkflowCheckpointStore } from "../src/memory/checkpoint.ts";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import type { WorkflowTraceEvent } from "../src/workflow/trace.ts";
import type { LLMProvider } from "../src/llm/provider.ts";
import { createWorkflowLLMService } from "../src/workflow/nodes/llm.ts";

const input = "请启动出行规划流程，安排去北京故宫的行程，起点和交通方式我稍后补充。";
describe("B3 planning input recovery", () => {
  it.each([
    JSON.stringify({
      origin: "",
      destination: "北京故宫",
      city: "北京",
      mode: "",
      confirmed: { origin: "" },
    }),
    JSON.stringify({ origin: null, destination: "北京故宫", city: "北京", mode: null }),
    JSON.stringify({ origin: "", destination: "北京故宫", city: "北京", mode: "flying" }),
    JSON.stringify({ origin: "", destination: "北京故宫", city: "北京", mode: "", approved: true }),
    "not JSON",
  ])(
    "preserves a waiting checkpoint after one invalid extraction, with no route call or automatic retry: %s",
    async (content) => {
      const generate = vi
        .fn<LLMProvider["generate"]>()
        .mockResolvedValueOnce({ type: "final", content })
        .mockResolvedValueOnce({
          type: "final",
          content: JSON.stringify({
            origin: "北京站",
            destination: "北京故宫",
            city: "北京",
            mode: "walking",
          }),
        });
      const checkpoints = new InMemoryWorkflowCheckpointStore(),
        registry = new ToolRegistry(),
        query = vi.fn(() => ({ resultId: "actual-query-result" }));
      registry.register(
        defineTool({
          name: "planRoute",
          description: "Synthetic policy-checked route",
          parameters: Type.Object(
            {
              origin: Type.String(),
              destination: Type.String(),
              city: Type.String(),
              mode: Type.Literal("walking"),
            },
            { additionalProperties: false },
          ),
          execute: query,
        }),
      );
      const runner = new WorkflowRunner(createTripPlanningWorkflow(), {
          checkpointStore: checkpoints,
          services: {
            provider: { generate },
            executor: new ToolExecutor(registry, {
              policyEngine: new PolicyEngine([{ toolName: "planRoute", effect: "read" }]),
            }),
          },
        }),
        events: WorkflowTraceEvent[] = [];
      const waiting = await runner.run(input, {
        sessionId: "trip-shape",
        onEvent: (e) => events.push(e),
      });
      expect(waiting.status).toBe("waiting_for_input");
      expect(waiting.state.request).toEqual({ origin: "", destination: "", city: "", mode: "" });
      expect(waiting.prompt).not.toContain("schema validation");
      expect(generate).toHaveBeenCalledTimes(1);
      expect(query).not.toHaveBeenCalled();
      expect((await checkpoints.load(waiting.runId))?.status).toBe("waiting_for_input");
      expect(events.some((e) => e.type === "workflow_llm_failed")).toBe(true);
      expect(JSON.stringify(events)).not.toContain("北京故宫");
      const completed = await runner.resumeById(
        waiting.runId,
        waiting.revision,
        "从北京站出发，步行，城市是北京",
        { sessionId: "trip-shape" },
      );
      expect(completed.status).toBe("completed");
      expect(completed.output?.resultId).toBe("actual-query-result");
      expect(generate).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect(generate.mock.calls[0][0][0].content).toContain(
        '"required":["origin","destination","city","mode"]',
      );
      expect(generate.mock.calls.map((c) => c[1])).toEqual([[], []]);
    },
  );
  it("keeps valid missing fields waiting and retains the supplied destination", async () => {
    const generate = vi.fn<LLMProvider["generate"]>().mockResolvedValue({
      type: "final",
      content: JSON.stringify({ origin: "", destination: "北京故宫", city: "北京", mode: "" }),
    });
    const s = await new WorkflowRunner(createTripPlanningWorkflow(), {
      services: { provider: { generate } },
    }).run(input);
    expect(s.status).toBe("waiting_for_input");
    expect(s.state.request.destination).toBe("北京故宫");
    expect(s.usage.toolCalls).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("does not promote an invalid meal extraction into confirmed restrictions", async () => {
    const generate = vi.fn<LLMProvider["generate"]>().mockResolvedValue({
      type: "final",
      content: JSON.stringify({
        peopleCount: 2,
        allergies: ["unverified"],
        avoidItems: [],
        confirmed: { approved: true },
      }),
    });
    const s = await new WorkflowRunner(createMealPlanningWorkflow(), {
      services: { provider: { generate } },
    }).run("请给2个人规划菜单");
    expect(s.status).toBe("waiting_for_input");
    expect(s.state.constraints).toEqual({ peopleCount: null, allergies: [], avoidItems: [] });
    expect(s.usage.toolCalls).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("pauses on a timed-out extraction without another model call", async () => {
    const generate = vi.fn<LLMProvider["generate"]>(() => new Promise(() => {}));
    const s = await new WorkflowRunner(createTripPlanningWorkflow(), {
      modelTimeoutMs: 10,
      services: { provider: { generate } },
    }).run(input);
    expect(s.status).toBe("waiting_for_input");
    expect(s.usage.toolCalls).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][2]?.signal?.aborted).toBe(true);
  });
  it("propagates cancellation and keeps hard input budgets instead of treating them as missing fields", async () => {
    const generate = vi.fn<LLMProvider["generate"]>(() => new Promise(() => {})),
      controller = new AbortController(),
      runner = new WorkflowRunner(createTripPlanningWorkflow(), {
        services: { provider: { generate } },
      });
    const pending = runner.run(input, { signal: controller.signal });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    controller.abort();
    expect((await pending).status).toBe("cancelled");
    const limited = await new WorkflowRunner(createTripPlanningWorkflow(), {
      maxModelInputTokens: 1,
      services: { provider: { generate } },
    }).run(input);
    expect(limited.status).toBe("failed");
    expect(limited.error?.code).toBe("WORKFLOW_LLM_INPUT_LIMIT");
    expect(generate).toHaveBeenCalledTimes(1);
  });
  it("counts the supplied output schema in the input budget before calling the model", async () => {
    const generate = vi.fn<LLMProvider["generate"]>(),
      beforeCall = vi.fn();
    const service = createWorkflowLLMService(
      { generate },
      {
        timeoutMs: 1000,
        maxInputTokens: 1000,
        maxOutputChars: 1000,
        isActive: () => true,
        beforeCall,
        afterCall: () => {},
      },
    );
    await expect(
      service.generate({
        schema: Type.Object({ value: Type.String({ description: "x".repeat(12000) }) }),
        messages: [
          { role: "system", content: "Return JSON" },
          { role: "user", content: "data" },
        ],
      }),
    ).rejects.toMatchObject({ code: "WORKFLOW_LLM_INPUT_LIMIT" });
    expect(generate).not.toHaveBeenCalled();
    expect(beforeCall).not.toHaveBeenCalled();
  });
});
