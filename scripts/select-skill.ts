import path from "node:path";

import { SkillRegistry } from "../src/skills/registry.js";

import { SkillSelector } from "../src/skills/selector.js";

import { SILVERLIFE_SKILL_ROUTES } from "../src/skills/routing.js";

async function main(): Promise<void> {
  const input = process.argv.slice(2).join(" ").trim();

  if (!input) {
    console.error('Usage: pnpm skills:select "推荐一道家常菜"');

    process.exitCode = 2;
    return;
  }

  const registry = new SkillRegistry(path.resolve(process.cwd(), "skills"));

  // H3.1：建立 Skill Catalog
  await registry.discover();

  // H3.2：选择器只读取 Catalog
  const selector = new SkillSelector(registry, SILVERLIFE_SKILL_ROUTES);

  const selection = selector.select(input);

  console.log("Selection:", JSON.stringify(selection, null, 2));

  if (selection.status !== "selected") {
    console.log("No Skill loaded. Continue normally or clarify.");
    return;
  }

  // 由应用层明确激活选中的 Skill。
  // 注意：Selector 自身不负责加载正文。
  const skill = await registry.load(selection.skill.name);

  console.log("\nActivated Skill:");
  console.log(skill.name);

  console.log("\nInstructions:");
  console.log(skill.instructions);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
