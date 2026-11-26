/**
 * 发现阶段只需要的轻量元信息。
 * 后续 H3.2 使用它进行 Skill 选择。
 */
export interface SkillDescriptor {
  readonly name: string;
  readonly description: string;
}

/**
 * 激活阶段才获得完整指导内容。
 */
export interface LoadedSkill extends SkillDescriptor {
  readonly instructions: string;
}
