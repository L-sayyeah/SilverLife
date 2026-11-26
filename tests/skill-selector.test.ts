import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

import os from "node:os";
import path from "node:path";

import { SkillRegistry } from "../src/skills/registry.ts";

import { SkillSelector, type SkillRoutingRule } from "../src/skills/selector.ts";

import { SILVERLIFE_SKILL_ROUTES } from "../src/skills/routing.ts";

let skillRoot: string;

beforeEach(async () => {
  skillRoot = await mkdtemp(path.join(os.tmpdir(), "silverlife-routing-"));
});

afterEach(async () => {
  await rm(skillRoot, {
    recursive: true,
    force: true,
  });

  vi.restoreAllMocks();
});

async function createSkill(name: string, description: string): Promise<void> {
  const directory = path.join(skillRoot, name);

  await mkdir(directory, {
    recursive: true,
  });

  const markdown = [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    "",
    `# ${name}`,
    "",
    "这是一个用于测试的 Skill。",
  ].join("\n");

  await writeFile(path.join(directory, "SKILL.md"), markdown, "utf8");
}

async function createRegistry(withCommunity = false): Promise<SkillRegistry> {
  await createSkill("recipe-recommendation", "根据食材推荐家常菜");

  if (withCommunity) {
    await createSkill("community-activities", "查询社区活动信息");
  }

  const registry = new SkillRegistry(skillRoot);

  await registry.discover();

  return registry;
}

describe("H3.2 Skill Selection", () => {
  it("selects recipe Skill for a cooking request", async () => {
    const registry = await createRegistry();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    const result = selector.select("我有番茄和鸡蛋，推荐一道菜");

    expect(result.status).toBe("selected");

    if (result.status !== "selected") {
      throw new Error("Expected selected Skill");
    }

    expect(result.skill.name).toBe("recipe-recommendation");

    expect(result.via).toBe("rules");
    expect(result.score).toBe(4);

    expect(result.matchedPhrases).toContain("推荐一道菜");
  });

  it("returns none for ordinary conversation", async () => {
    const registry = await createRegistry();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    expect(selector.select("你好，今天心情怎么样？")).toMatchObject({
      status: "none",
      reason: "no_match",
    });
  });

  it("respects explicit exclusion phrases", async () => {
    const registry = await createRegistry();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    expect(selector.select("不需要菜谱，我只想随便聊聊天")).toMatchObject({
      status: "none",
      reason: "no_match",
    });
  });

  it("supports explicit /skill:name activation", async () => {
    const registry = await createRegistry();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    const result = selector.select("/skill:recipe-recommendation 帮我安排晚餐");

    expect(result).toMatchObject({
      status: "selected",
      via: "explicit",
      score: null,
      taskInput: "帮我安排晚餐",
    });
  });

  it("rejects unknown explicit Skill names", async () => {
    const registry = await createRegistry();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    expect(selector.select("/skill:delete-profile 删除资料")).toMatchObject({
      status: "none",
      reason: "unknown_skill",
    });
  });

  it("rejects malformed explicit commands", async () => {
    const registry = await createRegistry();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    expect(selector.select("/skill:Invalid_Name 推荐菜谱")).toMatchObject({
      status: "none",
      reason: "invalid_command",
    });
  });

  it("does not auto-select English partial matches", async () => {
    const registry = await createRegistry();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    expect(selector.select("I am managing recipes in an app")).toMatchObject({
      status: "none",
      reason: "no_match",
    });
  });

  it("returns ambiguous when two Skills tie", async () => {
    const registry = await createRegistry(true);

    const rules: SkillRoutingRule[] = [
      {
        skillName: "recipe-recommendation",
        triggers: [{ phrase: "菜谱", weight: 4 }],
      },
      {
        skillName: "community-activities",
        triggers: [{ phrase: "社区活动", weight: 4 }],
      },
    ];

    const selector = new SkillSelector(registry, rules);

    const result = selector.select("请帮我找菜谱和社区活动");

    expect(result.status).toBe("ambiguous");

    if (result.status !== "ambiguous") {
      throw new Error("Expected ambiguity");
    }

    expect(result.candidates.map((candidate) => candidate.skill.name)).toEqual([
      "community-activities",
      "recipe-recommendation",
    ]);
  });

  it("does not load SKILL.md during selection", async () => {
    const registry = await createRegistry();

    const loadSpy = vi.spyOn(registry, "load");

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    const result = selector.select("推荐一道家常菜");

    expect(result.status).toBe("selected");

    // Selector 只调用 registry.list()
    expect(loadSpy).not.toHaveBeenCalled();

    if (result.status === "selected") {
      await registry.load(result.skill.name);
    }

    expect(loadSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects rules referring to unknown Skills", async () => {
    const registry = await createRegistry();

    expect(
      () =>
        new SkillSelector(registry, [
          {
            skillName: "unknown-skill",
            triggers: [{ phrase: "测试", weight: 2 }],
          },
        ]),
    ).toThrow("unknown Skill");
  });

  it("rejects duplicate routing rules", async () => {
    const registry = await createRegistry();

    expect(
      () => new SkillSelector(registry, [SILVERLIFE_SKILL_ROUTES[0]!, SILVERLIFE_SKILL_ROUTES[0]!]),
    ).toThrow("Duplicate Skill routing rule");
  });

  it("rejects invalid trigger weights", async () => {
    const registry = await createRegistry();

    expect(
      () =>
        new SkillSelector(registry, [
          {
            skillName: "recipe-recommendation",
            triggers: [{ phrase: "菜谱", weight: -1 }],
          },
        ]),
    ).toThrow("Invalid trigger weight");
  });
});
