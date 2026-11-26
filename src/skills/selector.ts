import type { SkillDescriptor } from "./types.js";
import { SkillRegistry } from "./registry.js";

/** 一个触发词及其权重 */
export interface SkillTrigger {
  readonly phrase: string;
  readonly weight: number;
}

/** 开发者定义的 Skill 路由规则 */
export interface SkillRoutingRule {
  readonly skillName: string;
  readonly triggers: readonly SkillTrigger[];
  readonly excludePhrases?: readonly string[];
}

export interface SkillSelectorOptions {
  /** 自动激活所需的最低分，默认 2 */
  minScore?: number;

  /** 前两名分数差小于等于此值则认为有歧义 */
  ambiguityMargin?: number;
}

export interface SkillCandidate {
  readonly skill: SkillDescriptor;
  readonly score: number;
  readonly matchedPhrases: readonly string[];
}

export type SkillSelection =
  | {
      readonly status: "selected";
      readonly via: "explicit" | "rules";
      readonly skill: SkillDescriptor;
      readonly score: number | null;
      readonly matchedPhrases: readonly string[];
      readonly taskInput: string;
    }
  | {
      readonly status: "none";
      readonly reason: "empty_input" | "no_match" | "unknown_skill" | "invalid_command";
      readonly taskInput: string;
    }
  | {
      readonly status: "ambiguous";
      readonly candidates: readonly SkillCandidate[];
      readonly taskInput: string;
    };

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/**
 * 中文使用短语包含匹配。
 * 英文使用词边界匹配，防止 recipe 误匹配 recipes。
 */
function containsPhrase(normalizedInput: string, phrase: string): boolean {
  const target = normalize(phrase);

  if (!target) {
    return false;
  }

  // 包含汉字的短语适用子串匹配
  if (/\p{Script=Han}/u.test(target)) {
    return normalizedInput.includes(target);
  }

  // 其余短语要求两端不是单词字符
  let offset = 0;

  while (true) {
    const index = normalizedInput.indexOf(target, offset);

    if (index < 0) {
      return false;
    }

    const end = index + target.length;

    const before = index > 0 ? normalizedInput[index - 1] : undefined;

    const after = end < normalizedInput.length ? normalizedInput[end] : undefined;

    const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_]/u.test(char);

    if (!isWord(before) && !isWord(after)) {
      return true;
    }

    offset = index + 1;
  }
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export class SkillSelector {
  private readonly rules: readonly SkillRoutingRule[];
  private readonly minScore: number;
  private readonly ambiguityMargin: number;

  constructor(
    private readonly registry: SkillRegistry,
    rules: readonly SkillRoutingRule[],
    options: SkillSelectorOptions = {},
  ) {
    this.minScore = options.minScore ?? 2;
    this.ambiguityMargin = options.ambiguityMargin ?? 0;

    if (!isPositiveInteger(this.minScore)) {
      throw new Error("minScore must be a positive integer");
    }

    if (!Number.isSafeInteger(this.ambiguityMargin) || this.ambiguityMargin < 0) {
      throw new Error("ambiguityMargin must be a non-negative integer");
    }

    const knownSkills = new Set(registry.list().map((skill) => skill.name));

    const seenRules = new Set<string>();

    // 复制并校验规则，避免外部修改影响选择行为
    this.rules = rules.map((rule) => {
      if (!knownSkills.has(rule.skillName)) {
        throw new Error(`Routing rule references unknown Skill: ${rule.skillName}`);
      }

      if (seenRules.has(rule.skillName)) {
        throw new Error(`Duplicate Skill routing rule: ${rule.skillName}`);
      }

      seenRules.add(rule.skillName);

      if (rule.triggers.length === 0) {
        throw new Error(`Skill has no triggers: ${rule.skillName}`);
      }

      const seenTriggers = new Set<string>();

      const triggers = rule.triggers.map((trigger) => {
        const normalized = normalize(trigger.phrase);

        if (!normalized) {
          throw new Error(`Empty trigger: ${rule.skillName}`);
        }

        if (seenTriggers.has(normalized)) {
          throw new Error(`Duplicate trigger: ${rule.skillName}`);
        }

        if (!isPositiveInteger(trigger.weight)) {
          throw new Error(`Invalid trigger weight: ${rule.skillName}`);
        }

        seenTriggers.add(normalized);

        return {
          phrase: normalized,
          weight: trigger.weight,
        };
      });

      const excludePhrases = (rule.excludePhrases ?? []).map((phrase) => {
        const value = normalize(phrase);

        if (!value) {
          throw new Error(`Empty exclusion: ${rule.skillName}`);
        }

        return value;
      });

      return {
        skillName: rule.skillName,
        triggers,
        excludePhrases,
      };
    });
  }

  select(input: string): SkillSelection {
    const taskInput = input.trim();

    if (!taskInput) {
      return {
        status: "none",
        reason: "empty_input",
        taskInput,
      };
    }

    const skills = new Map(this.registry.list().map((skill) => [skill.name, skill]));

    // 优先处理显式命令：/skill:name 用户任务
    if (taskInput.startsWith("/skill:")) {
      const command = /^\/skill:([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/u.exec(taskInput);

      if (!command) {
        return {
          status: "none",
          reason: "invalid_command",
          taskInput,
        };
      }

      const skill = skills.get(command[1]!);

      if (!skill) {
        return {
          status: "none",
          reason: "unknown_skill",
          taskInput,
        };
      }

      return {
        status: "selected",
        via: "explicit",
        skill,
        score: null,
        matchedPhrases: [],
        taskInput: taskInput.slice(command[0].length).trim(),
      };
    }

    // 自动选择：匹配受信任的路由规则
    const normalizedInput = normalize(taskInput);
    const candidates: SkillCandidate[] = [];

    for (const rule of this.rules) {
      const skill = skills.get(rule.skillName);

      // Skill 已从 Registry 移除时忽略旧规则
      if (!skill) {
        continue;
      }

      // 明确的排除短语具有优先级
      if (rule.excludePhrases?.some((phrase) => containsPhrase(normalizedInput, phrase))) {
        continue;
      }

      let score = 0;
      const matchedPhrases: string[] = [];

      for (const trigger of rule.triggers) {
        if (containsPhrase(normalizedInput, trigger.phrase)) {
          score += trigger.weight;
          matchedPhrases.push(trigger.phrase);
        }
      }

      if (score >= this.minScore) {
        candidates.push({
          skill,
          score,
          matchedPhrases,
        });
      }
    }

    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        (a.skill.name < b.skill.name ? -1 : a.skill.name > b.skill.name ? 1 : 0),
    );

    if (candidates.length === 0) {
      return {
        status: "none",
        reason: "no_match",
        taskInput,
      };
    }

    const best = candidates[0]!;

    // 多个候选非常接近时，不武断选第一个
    const closeCandidates = candidates.filter(
      (candidate) => best.score - candidate.score <= this.ambiguityMargin,
    );

    if (closeCandidates.length > 1) {
      return {
        status: "ambiguous",
        candidates: closeCandidates,
        taskInput,
      };
    }

    return {
      status: "selected",
      via: "rules",
      skill: best.skill,
      score: best.score,
      matchedPhrases: best.matchedPhrases,
      taskInput,
    };
  }
}
