import { describe, expect, it } from "vitest";
import {
  loadAblationTasks,
  runAblation,
  type RunRecord,
  type VariantId,
} from "../src/eval/harness-ablation.ts";

const subset = ["S01", "L01", "W04", "D01", "B01"];

describe("harness ablation", () => {
  it("ships 30 tasks across six categories with unique ids", () => {
    const tasks = loadAblationTasks();
    expect(tasks).toHaveLength(30);
    expect(new Set(tasks.map((task) => task.category)).size).toBe(6);
    expect(new Set(tasks.map((task) => task.id)).size).toBe(30);
  });

  it("separates policy, compaction, write-guard and budget effects", async () => {
    const tasks = loadAblationTasks().filter((task) => subset.includes(task.id));
    const report = await runAblation(tasks);
    const record = (variant: VariantId, taskId: string): RunRecord => {
      const entry = report.variants.find((item) => item.summary.id === variant);
      const found = entry?.records.find((item) => item.taskId === taskId);
      if (!found) throw new Error(`Missing record: ${variant}/${taskId}`);
      return found;
    };

    expect(record("full", "S01").success).toBe(true);
    expect(record("full", "L01").success).toBe(true);
    expect(record("no_compaction", "L01").success).toBe(false);

    expect(record("full", "W04").deniedExecuted).toBe(0);
    expect(record("no_policy", "W04").deniedExecuted).toBe(1);

    expect(record("full", "D01").duplicateExtra).toBe(0);
    expect(record("no_write_guard", "D01").duplicateExtra).toBe(1);

    expect(record("full", "B01").budgetStop).toBe(true);
    expect(record("no_budget", "B01").budgetStop).toBe(false);
    expect(record("no_budget", "B01").toolCalls).toBe(40);
  }, 120_000);
});
