import { lstat, readFile, readdir } from "node:fs/promises";

import path from "node:path";

import { parseSkillDocument } from "./parser.js";

import type { LoadedSkill, SkillDescriptor } from "./types.js";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";

interface SkillEntry {
  readonly descriptor: SkillDescriptor;
  readonly filePath: string;
}

export class SkillRegistry {
  private entries: Map<string, SkillEntry> = new Map();

  constructor(private readonly rootDirectory: string) {}

  /**
   * 发现 Skill。
   * 只保存 metadata，不保存 Markdown 正文。
   */
  async discover(): Promise<readonly SkillDescriptor[]> {
    const root = path.resolve(this.rootDirectory);
    const rootStat = await lstat(root);

    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error("Skill root must be a real directory");
    }

    const dirEntries = await readdir(root, {
      withFileTypes: true,
    });

    const nextEntries = new Map<string, SkillEntry>();

    for (const entry of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue;
      }

      const filePath = path.join(root, entry.name, "SKILL.md");

      let markdown: string;

      try {
        markdown = await this.readSkillFile(filePath);
      } catch (error) {
        // 没有 SKILL.md 的普通目录不是 Skill。
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          continue;
        }

        throw error;
      }
      const parsed = parseSkillDocument(markdown, entry.name);

      if (nextEntries.has(parsed.name)) {
        throw new Error(`Duplicate Skill: ${parsed.name}`);
      }

      nextEntries.set(parsed.name, {
        descriptor: {
          name: parsed.name,
          description: parsed.description,
        },
        filePath,
      });
    }
    this.entries = nextEntries;
    return this.list();
  }

  list(): SkillDescriptor[] {
    return Array.from(this.entries.values(), ({ descriptor }) => ({
      name: descriptor.name,
      description: descriptor.description,
    }));
  }

  /**
   * 激活时才重新读取完整 SKILL.md。
   */
  async load(name: string): Promise<LoadedSkill> {
    const entry = this.entries.get(name);

    if (!entry) {
      throw new Error(`Skill not registered: ${name}`);
    }

    const markdown = await this.readSkillFile(entry.filePath);

    const skill = parseSkillDocument(markdown, name);

    // 元数据改变后要求重新 discover，
    // 避免 Registry 中的信息与实际指导不一致。
    if (skill.description !== entry.descriptor.description) {
      throw new Error(`Skill metadata changed; rediscover: ${name}`);
    }

    return skill;
  }

  private async readSkillFile(filePath: string): Promise<string> {
    const info = await lstat(filePath);

    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`Skill must be a regular file: ${filePath}`);
    }

    if (info.size > DEFAULT_CONTENT_LIMITS.skillFileBytes) {
      throw new Error(
        `SKILL.md exceeds ${DEFAULT_CONTENT_LIMITS.skillFileBytes} bytes: ${filePath}`,
      );
    }

    const content = await readFile(filePath, "utf8");

    // 文件可能在 lstat 与 readFile 之间变化。
    if (Buffer.byteLength(content, "utf8") > DEFAULT_CONTENT_LIMITS.skillFileBytes) {
      throw new Error(`SKILL.md exceeds size limit: ${filePath}`);
    }

    return content;
  }
}
