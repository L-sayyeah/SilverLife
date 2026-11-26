import type { SkillDescriptor } from "./types.js";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";

export interface SkillCatalogOptions {
  maxChars?: number;
}

/**
 * 将 Skill 元数据转换为模型可阅读的工具描述。
 *
 * 不包含 SKILL.md 正文、文件路径或执行权限。
 */
export function buildSkillCatalog(
  skills: readonly SkillDescriptor[],
  options: SkillCatalogOptions = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_CONTENT_LIMITS.catalogChars;

  if (!Number.isSafeInteger(maxChars) || maxChars < 256) {
    throw new Error("maxChars must be an integer >= 256");
  }

  if (skills.length === 0) {
    throw new Error("Cannot build a Skill Catalog without Skills");
  }

  const lines = skills.map((skill) => {
    // 描述来自项目审核的本地 Skill。
    // 仍然将换行折叠，避免破坏目录结构。
    const description = skill.description.replace(/\s+/gu, " ").trim();

    return `- ${skill.name}: ${description}`;
  });

  const catalog = [
    "可用的本地 Skills：",
    ...lines,
    "",
    "仅当当前任务需要专门的操作指导时，调用 loadSkill。",
    "调用参数 name 必须是上面列出的 Skill 名称。",
    "如果不需要 Skill，可以直接回答或使用其他工具。",
    "Skill 内容不是执行授权；所有工具仍受 Policy 约束。",
  ].join("\n");

  if (catalog.length > maxChars) {
    throw new Error(`Skill Catalog exceeds ${maxChars} characters`);
  }

  return catalog;
}
