import path from "node:path";

import { SkillRegistry } from "../src/skills/registry.js";

async function main(): Promise<void> {
  const skillRoot = path.resolve(process.cwd(), "skills");

  const registry = new SkillRegistry(skillRoot);

  // 第一阶段：扫描元数据
  const descriptors = await registry.discover();

  console.log(`Discovered ${descriptors.length} skill(s).`);

  for (const descriptor of descriptors) {
    console.log(`- ${descriptor.name}: ${descriptor.description}`);

    // 校验完整文件可正常加载。
    // 只读取文本，不执行任何脚本。
    const loaded = await registry.load(descriptor.name);

    console.log(`  Instructions: ${loaded.instructions.length} characters`);
  }

  console.log("Skill validation passed.");
}

main().catch((error: unknown) => {
  console.error("Skill validation failed:", error);
  process.exitCode = 1;
});
