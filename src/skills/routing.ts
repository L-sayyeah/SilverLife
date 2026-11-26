import type { SkillRoutingRule } from "./selector.js";

/**
 * 第一版只有一个真实 Skill。
 * 后续 H3 添加新 Skill 时再扩展规则。
 */
export const SILVERLIFE_SKILL_ROUTES: readonly SkillRoutingRule[] = [
  {
    skillName: "recipe-recommendation",

    triggers: [
      { phrase: "菜谱", weight: 4 },
      { phrase: "食谱", weight: 4 },
      { phrase: "推荐一道菜", weight: 4 },
      { phrase: "做什么菜", weight: 4 },

      { phrase: "家常菜", weight: 3 },
      { phrase: "今天吃什么", weight: 3 },

      { phrase: "晚餐", weight: 2 },
      { phrase: "晚饭", weight: 2 },
      { phrase: "早餐", weight: 2 },
      { phrase: "午餐", weight: 2 },
      { phrase: "食材", weight: 2 },
      { phrase: "做饭", weight: 2 },
      { phrase: "做菜", weight: 2 },

      { phrase: "recipe", weight: 3 },
    ],

    excludePhrases: ["不需要菜谱", "不要推荐菜谱", "不想做饭", "不想做菜"],
  },
];
