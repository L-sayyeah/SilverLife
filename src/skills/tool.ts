import Type from "typebox";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";

import { defineTool } from "../tools/registry.js";

import { SkillRegistry } from "./registry.js";

import { buildSkillCatalog } from "./catalog.js";

export interface LoadSkillToolOptions {
  /**
   * 完整序列化后的工具成功结果上限。
   *
   * 默认值小于 ToolExecutor 的单次输出预算；仍受后续各层预算约束。
   */
  maxSerializedResultChars?: number;

  maxCatalogChars?: number;
}

/**
 * 创建供 LLM 原生 Function Calling 使用的 loadSkill 工具。
 *
 * Skill 选择由 LLM 决定；
 * 本函数只负责受控地读取已注册的 Skill。
 */
export function createLoadSkillTool(registry: SkillRegistry, options: LoadSkillToolOptions = {}) {
  const maxResultChars =
    options.maxSerializedResultChars ?? DEFAULT_CONTENT_LIMITS.skillResultChars;

  if (!Number.isSafeInteger(maxResultChars) || maxResultChars < 512) {
    throw new Error("maxSerializedResultChars must be >= 512");
  }

  const descriptors = registry.list();

  // 只有真正发现过 Skill，才能注册这个工具。
  if (descriptors.length === 0) {
    throw new Error("No Skills discovered; call discover() first");
  }

  const availableNames = new Set(descriptors.map((skill) => skill.name));

  const catalog = buildSkillCatalog(descriptors, {
    maxChars: options.maxCatalogChars ?? DEFAULT_CONTENT_LIMITS.catalogChars,
  });

  return defineTool({
    name: "loadSkill",

    description: [
      "读取已注册的本地 Skill 操作指导。",
      "你可以自主判断是否需要调用。",
      "不要重复加载已经在本次对话中获得的相同指导。",
      catalog,
    ].join("\n\n"),

    parameters: Type.Object(
      {
        name: Type.String({
          description: "需要加载的 Skill 名称",
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
        }),
      },
      {
        additionalProperties: false,
      },
    ),

    execute: async ({ name }) => {
      // 仅允许精确命中已登记的名称。
      // 绝不能把 name 当作文件路径使用。
      if (!availableNames.has(name)) {
        return {
          status: "unavailable" as const,
          code: "SKILL_NOT_FOUND" as const,
          name,
        };
      }

      let skill;

      try {
        // H3.1 已经实现：
        // 只读取 Registry 登记的 SKILL.md
        skill = await registry.load(name);
      } catch {
        // 不向模型泄露本地文件系统路径或异常栈。
        return {
          status: "unavailable" as const,
          code: "SKILL_LOAD_FAILED" as const,
          name,
        };
      }

      const result = {
        status: "loaded" as const,
        skill: {
          name: skill.name,
          description: skill.description,
          instructions: skill.instructions,
        },
      };

      /*
       * defineTool 会把正常返回值包装成：
       *
       * {
       *   ok: true,
       *   data: result
       * }
       *
       * 因此预先计算完整序列化大小，
       * 而不是只检查 instructions.length。
       */
      const serialized = JSON.stringify({
        ok: true,
        data: result,
      });

      if (serialized.length > maxResultChars) {
        // 不返回半份 SKILL.md。
        return {
          status: "unavailable" as const,
          code: "SKILL_TOO_LARGE" as const,
          name,
          maxResultChars,
          actualChars: serialized.length,
        };
      }

      return result;
    },
  });
}
