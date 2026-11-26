# P1 最小 Agent Runtime

状态：In Progress

## 目标与用户价值

以单 Agent 和本地菜谱数据完成第一阶段生活建议演示，为后续健康知识、情感交流及社区活动能力提供可验证的运行基础。

## 当前背景

项目已有 H1 工程基础、最小 Agent 循环和部分 P1 工具层代码；[架构](../../ARCHITECTURE.md)中的完整 Agent 系统仍是计划。生活场景的行为和安全边界见[生活丰富需求](../requirements/lifestyle.md)，交付顺序见[MVP 范围](../product/mvp.md)。

## 本次目录准备

目录骨架已建立。`src/agent/runtime.ts` 可调用传入的模型提供方、处理工具调用并限制模型调用次数。`src/llm/openai-compatible.ts` 提供 Chat Completions 兼容适配器，`src/app/cli.ts` 提供终端会话入口。`src/tools/registry.ts` 可注册和校验工具，`src/tools/executor.ts` 可执行已注册工具，并返回结构化工具消息。`src/tools/recipes.ts` 包含本地演示菜谱搜索。菜谱详情、外部可信数据源及相关测试仍未实现。

## 后续实施步骤

- [x] 明确最小 Runtime 的输入、输出、工具调用和模型调用次数上限。
- [x] 实现最小 Agent 循环并覆盖结束、工具调用、次数上限和空输入。
- [x] 实现工具注册与执行，并覆盖主要失败路径。
- [x] 实现 Chat Completions 兼容适配器和终端会话入口。
- [ ] 实现完整会话管理、菜谱详情及安全策略。
- [ ] 补充本地菜谱样例，显著标明数据来源与演示性质。
- [ ] 补充正常、失败和高风险场景测试与评估。
- [ ] 运行 `pnpm check` 并按实际实现更新架构文档。

## 风险与未决事项

适配器需要用户提供兼容服务的 API Key、模型名和地址；尚未用真实服务验证不同提供方的兼容性。持久会话和安全策略仍待实现，终端会话只保留进程内历史。
