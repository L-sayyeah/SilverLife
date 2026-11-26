import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { ChatApplication, type ChatEvent } from "../src/app/chat-application.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import { planningFixture } from "./helpers/planning-fixture.ts";
import { howtocookRecipe } from "./helpers/howtocook-fixture.ts";

describe("day menu result publication", () => {
  it("shows one repaired menu per turn while old result references remain readable", async () => {
    const remote = planningFixture({
      recipeForQuery: (q) => ({ ...howtocookRecipe, name: q + "的做法", id: `synthetic-${q}` }),
    });
    const app = new ChatApplication({
      factory: prepareRuntimeFactory({
        offline: true,
        demoReminders: false,
        mcpSetup: remote.setup,
        provider: {
          async generate(messages) {
            const last = messages.at(-1);
            if (last?.role === "tool" && last.name === "replaceMeal")
              return { type: "final", content: "三餐已整理在一张菜单卡中。" };
            return {
              type: "tool_calls",
              calls: [
                {
                  id: randomUUID(),
                  name: last?.role === "tool" ? "replaceMeal" : "planMeals",
                  argumentsJson: JSON.stringify(
                    last?.role === "tool"
                      ? {
                          resultId: JSON.parse(last.content).data.resultId,
                          day: "一天",
                          meal: "dinner",
                          recipeQuery: "清蒸南瓜",
                        }
                      : { period: "day" },
                  ),
                },
              ],
            };
          },
        },
      }),
    });
    try {
      const session = await app.createSession({ persistent: false }),
        events: ChatEvent[] = [];
      await app.chat(
        session.id,
        { input: "给我制定一天的菜谱，我牙口不好，想吃清淡的", requestId: randomUUID() },
        (e) => events.push(e),
      );
      expect(events.find((e) => e.type === "done")?.status).toBe("completed");
      const artifacts = events.filter((e) => e.type === "artifact" && e.kind === "business");
      expect(artifacts).toHaveLength(2);
      const visible = await app.businessResults(session.id);
      expect(visible.items).toHaveLength(1);
      expect(visible.items[0]!.id).toBe(artifacts[1]!.resultId);
      const original = await app.businessResult(session.id, artifacts[0]!.resultId);
      expect(original.kind).toBe("menu");
      expect(remote.calls).toHaveLength(4);
    } finally {
      await app.close();
    }
  });
});
