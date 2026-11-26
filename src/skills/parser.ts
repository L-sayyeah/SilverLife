import { parseDocument } from "yaml";

import type { LoadedSkill } from "./types.js";

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析一个 SKILL.md。
 *
 * directoryName 是 SKILL.md 所在目录的名称，
 * 必须与 frontmatter 中的 name 一致。
 */
export function parseSkillDocument(markdown: string, directoryName: string): LoadedSkill {
  // frontmatter 前可有空行，但不能有其他内容。
  // 支持 LF、CRLF 和 UTF-8 BOM。
  const match =
    /^(?:\uFEFF)?(?:[ \t]*\r?\n)*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(markdown);

  if (!match) {
    throw new Error(`Invalid SKILL.md in ${directoryName}: missing YAML frontmatter`);
  }

  const yamlText = match[1]!;
  const instructions = markdown.slice(match[0].length).trim();

  const document = parseDocument(yamlText, {
    uniqueKeys: true,
    strict: true,
  });

  if (document.errors.length > 0) {
    throw new Error(
      `Invalid SKILL.md in ${directoryName}: ` +
        document.errors.map((error) => error.message).join("; "),
    );
  }

  // 解析结果来自文件，必须按 unknown 验证。
  let metadata: unknown;

  try {
    metadata = document.toJS({
      maxAliasCount: 0,
    });
  } catch {
    throw new Error(`Invalid SKILL.md in ${directoryName}: unsupported YAML alias`);
  }

  if (!isRecord(metadata)) {
    throw new Error(`Invalid SKILL.md in ${directoryName}: frontmatter must be a mapping`);
  }

  const { name, description } = metadata;

  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > 64 ||
    !SKILL_NAME_PATTERN.test(name)
  ) {
    throw new Error(`Invalid Skill name in ${directoryName}`);
  }

  if (name !== directoryName) {
    throw new Error(`Skill name "${name}" must match directory "${directoryName}"`);
  }

  if (
    typeof description !== "string" ||
    description.trim().length === 0 ||
    description.length > 1024
  ) {
    throw new Error(`Invalid Skill description in ${directoryName}`);
  }

  if (!instructions) {
    throw new Error(`Skill ${name} must contain instructions`);
  }

  return {
    name,
    description: description.trim(),
    instructions,
  };
}
