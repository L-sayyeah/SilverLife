# ADR-0001：工程基础与单 Agent 优先

状态：已修订（本机开发环境见下方说明）  
日期：2026-10-13

2026-10-16 修订：开发环境改为本机 Node.js 24 和 pnpm 10，依赖使用 `pnpm install --frozen-lockfile` 安装，检查命令直接运行 `pnpm check`。下文的 Docker 决策与代价记录保留为历史背景。

## 背景

SilverLife 的核心任务是为老年人提供真实可用的生活服务，同时通过项目积累 Agent 工程能力。早期过度建设自研 Harness 或多 Agent 框架会推迟真实产品验证。

## 决策

- 在 Windows + WSL2 上使用 Docker 开发环境。
- 使用 TypeScript、Node.js、pnpm、Vitest、ESLint、Prettier。
- 项目级 Harness 使用简短入口文档、按需知识文档和可执行检查。
- 产品初期以 **单 Agent + 工具模块** 起步；必要时再引入多 Agent 和复杂规划。
- 外部动态数据从可信 API 获得；无来源时只能使用明确标注的模拟数据。

## 代价和替代方案

- Docker 增加少量资源开销；换取环境一致性。
- 单 Agent 初期能力边界更简单；将来复杂任务可能需要拆分。
- 项目知识先通过文档索引与文件搜索管理，不提前引入向量知识库。

## 何时重新评估

当评测表明单 Agent 多步骤任务失败率显著升高、上下文检索准确率下降，或需要独立服务部署时，重新考虑工作流、检索或部署架构。

参考：[当前架构](../../ARCHITECTURE.md)、[MVP](../product/mvp.md)。
