import { describe, it, expect } from "vitest";
import { createDemoReminderTool } from "../src/tools/reminders.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";

describe("demo reminders", () => {
  it("stores an approved demo reminder only in process memory", async () => {
    const demo = createDemoReminderTool(),
      registry = new ToolRegistry();
    registry.register(demo.tool);
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([{ toolName: "createReminder", effect: "write" }]),
      approvalHandler: async () => true,
    });
    const result = JSON.parse(
      (
        await executor.execute({
          id: "demo-approved",
          name: "createReminder",
          argumentsJson: JSON.stringify({ time: " 明天09:00 ", text: " 带水 " }),
        })
      ).content,
    );
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({
      time: "明天09:00",
      text: "带水",
      source: "local_demo",
      scheduled: false,
    });
    const listed = demo.listReminders();
    listed[0]!.text = "modified";
    expect(demo.listReminders()[0]!.text).toBe("带水");
    expect(createDemoReminderTool().listReminders()).toEqual([]);
  });
  it("rejected or invalid calls never create a demo reminder", async () => {
    const demo = createDemoReminderTool(),
      registry = new ToolRegistry();
    registry.register(demo.tool);
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([{ toolName: "createReminder", effect: "write" }]),
      approvalHandler: async () => false,
    });
    for (const [id, args] of [
      ["denied", { time: "明天09:00", text: "带水" }],
      ["invalid", { time: " ", text: "带水" }],
    ] as const) {
      const result = JSON.parse(
        (
          await executor.execute({
            id,
            name: "createReminder",
            argumentsJson: JSON.stringify(args),
          })
        ).content,
      );
      expect(result.ok).toBe(false);
    }
    expect(demo.listReminders()).toEqual([]);
  });
});
