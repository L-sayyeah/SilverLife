import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseSkillDocument } from "../src/skills/parser.ts";
import { SkillRegistry } from "../src/skills/registry.ts";
import { SILVERLIFE_SKILL_ROUTES } from "../src/skills/routing.ts";
import { SkillSelector } from "../src/skills/selector.ts";

describe("parseSkillDocument", () => {
  it.each(["\n", "\r\n", " \t\r\n", "\uFEFF\r\n"])(
    "accepts blank lines before frontmatter: %j",
    (prefix) => {
      const markdown = `${prefix}---\nname: example\ndescription: Example skill\n---\n\nInstructions`;

      expect(parseSkillDocument(markdown, "example")).toEqual({
        name: "example",
        description: "Example skill",
        instructions: "Instructions",
      });
    },
  );

  it("rejects ordinary text before frontmatter", () => {
    const markdown =
      "Introduction\n---\nname: example\ndescription: Example skill\n---\nInstructions";

    expect(() => parseSkillDocument(markdown, "example")).toThrow("missing YAML frontmatter");
  });
});

describe("SkillRegistry", () => {
  it("discovers and loads the recipe recommendation skill", async () => {
    const skillRoot = fileURLToPath(new URL("../skills/", import.meta.url));
    const registry = new SkillRegistry(skillRoot);

    const descriptors = await registry.discover();

    expect(descriptors).toContainEqual({
      name: "recipe-recommendation",
      description: expect.stringContaining("家常菜谱"),
    });

    const skill = await registry.load("recipe-recommendation");

    expect(skill.name).toBe("recipe-recommendation");
    expect(skill.instructions).toContain("searchRecipes");
  });
});

describe("SkillSelector routes", () => {
  it("selects the recipe skill for a recipe request", async () => {
    const skillRoot = fileURLToPath(new URL("../skills/", import.meta.url));
    const registry = new SkillRegistry(skillRoot);
    await registry.discover();

    const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

    expect(selector.select("推荐一道家常菜")).toMatchObject({
      status: "selected",
      via: "rules",
      skill: { name: "recipe-recommendation" },
    });
    expect(selector.select("明天提醒我吃药")).toMatchObject({
      status: "none",
      reason: "no_match",
    });
  });
});
