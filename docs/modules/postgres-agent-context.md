# PostgreSQL M2：Agent Context 持久化与恢复

## 范围与入口

M2 基于 [M1 可见对话存储](./postgres-memory.md) 增加完整 Agent 消息、ToolCall/ToolResult 和 `ContextState` 快照。继续使用根目录 `.env` 的 `DB_*` 或优先的 `DATABASE_URL`，保留连接池、超时、脱敏及专用测试库保护。

按源码包增量合并，使用项目已有的 Agent 类型和质量门禁。当前 [聊天入口](./chat-interface.md) 已把 M2 接入实际 Runtime：网页保存会话、CLI 的 `AGENT_MEMORY=1` 路径会提交和恢复快照；M3/M4 临时参考资料不进入快照。Workflow Checkpoint、工具加载集合、读缓存及写操作 Guard 尚未持久化。用户身份和敏感内容存储授权仍由可信应用入口提供。

## 代码组织

| 文件                                                                                    | 职责                                                                                              |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [context/types.ts](../../src/memory/context/types.ts)                                   | 复用 Agent 类型；校验消息顺序、工具配对、JSON、快照大小及当前输入/回复；提供当前 Runtime 状态解码 |
| [persistence/migrations-m2.ts](../../src/memory/persistence/migrations-m2.ts)           | v1 → v2 增量迁移，创建 `agent_context_snapshots`                                                  |
| [persistence/context-store.ts](../../src/memory/persistence/context-store.ts)           | 在已有事务内写入快照；读取时检查用户归属和已完成历史水位                                          |
| [persistence/conversation-store.ts](../../src/memory/persistence/conversation-store.ts) | `finishTurn()` 可将回复与快照原子提交，保持原 M1 调用有效                                         |
| [manager.ts](../../src/memory/manager.ts)                                               | 续租、选择恢复历史、执行 Runtime、校验结果、提交终态和快照                                        |

## 一轮请求如何运行

```mermaid
flowchart TD
  A[收到带可信身份的请求] --> B[M1 startTurn：登记请求和用户消息]
  B --> C{同一 requestId 已存在？}
  C -->|是| D[返回已有状态]
  C -->|否| E[读取 M2 快照]
  E --> F{快照水位和 ContextState 兼容？}
  F -->|是| G[完整 Agent 消息和状态]
  F -->|否| H[M1 已完成可见历史]
  G --> I[AgentRuntime 执行；期间定时续租]
  H --> I
  I --> J{成功且未取消？}
  J -->|是| K[校验消息与当前输入、最终回复]
  K --> L[同一事务提交终态、助手消息、快照]
  J -->|否| M[记录取消或失败；保留旧快照]
```

快照保存失败时，回复、序号、终态及快照写入一起回滚；请求保留 `pending`，由租约机制后续标记中断。数据库提交结果不明时，调用方应按原 `requestId` 查询确认。这里没有重试业务执行的逻辑。

## 与当前 Runtime 的适配

- 消息类型复用 `src/agent/types.ts`，结构检查沿用已有 `assertAgentMessages`。ToolCall ID 按一轮用户请求去重，允许不同 Run 使用相同 ID。
- 错误参数也可能产生正常配对的 Executor 错误结果，因此 `argumentsJson` 原样保存；恢复历史不会执行其中的工具调用。
- Runtime 结果开头的可信 `system` 提示在保存前移除；持久化消息中其他位置出现 `system` 会被拒绝。新 Run 由 Runtime 重新创建系统提示。
- JSON 校验复用 `jsonClone`，拒绝函数、getter、服务对象、非有限数值等会被序列化丢弃或改变的数据。
- 默认快照上限为 **512 条消息、512 KiB UTF-8**，消息和 ContextState 一起计费。默认 Runtime 的 Manager 在超限时先移除摘要已经覆盖的原始轮次，再保留能放入预算的最近完整轮次；摘要正文保留，`compactedTurnCount` 按保留历史重新归零。不会切断 ToolCall/ToolResult 配对，也不会把被省略的原文伪称为已经生成摘要。
- 如果当前单轮工具记录本身超过快照容量，M2 降级为该轮真实用户输入和最终回复，保证已完成回复仍可和 M1 原子提交。M1 的历史对话不因快照裁剪而删除。M2 是续接缓存，不是永久保存全部工具原文的审计库；恢复时可能需要重新读取已省略的业务详情。
- 只有默认、可解码的 Runtime ContextState 使用上述保留策略。通用 `prepareAgentContext()`、数据库读取和自定义状态仍执行严格上限；未知状态不猜测游标语义。所有原始消息先通过协议及 JSON 校验，非法工具链不能靠裁剪隐藏；最小用户/回复和状态仍超限时明确失败。
- `ContextState` 按 JSON 保存。默认解码检查当前项目的 `summary: string | null` 和非负整数 `compactedTurnCount`，并核对覆盖轮次数未超出已保存历史。不兼容时改用 M1 历史；自定义状态可通过 `decodeContextState` 显式解码。

快照的 `lastCompletedSeq` 必须等于当前会话最新 completed 对话的消息序号。其他 M1/Workflow 写入更新的可见对话后，旧快照会回退；两份历史不会拼接。消息损坏或 ToolCall 协议非法会拒绝恢复，数据库连接或权限异常也不会被伪装成普通缓存未命中。

## 应用层调用

已有可信应用层可以显式构造以下入口，`agentRuntime` 直接使用现有实例：

```typescript
const contextStore = new PgAgentContextStore(db, sessions);
const service = new PersistentConversationService(sessions, conversations, agentRuntime, {
  contextStore,
});

const result = await service.answer(
  { userId: authenticatedUserId },
  sessionId,
  requestId,
  userInput,
  { signal },
);
```

`contextStore` 可选：不传时保留 M1 的可见历史与返回值契约。新请求生成新 `requestId`，同一次请求重发沿用原 ID。

## 验证命令

```powershell
# 只读连接检查
pnpm memory:check

# 显式逐步升级至最新 Schema v4，包含 M1/M2/M3/M4；已有数据保留
pnpm memory:migrate

# 真实数据库 + 脚本模型 + 实际 Runtime，验证新 Pool/Service 恢复和请求防重
pnpm memory:smoke:m2

# .env 配置 TEST_DB_NAME=silverlife_test，或独立 TEST_POSTGRES_URL；测试库需先创建
pnpm memory:test:m2
pnpm memory:test

# 离线测试与完整门禁，不加载 .env 或访问数据库
pnpm exec vitest run tests/m2-protocol.test.ts tests/m2-manager.test.ts tests/memory-database.test.ts
pnpm release:check
```

`memory:smoke:m2` 创建唯一的 `m2_smoke_` 演示用户，使用合成消息，不调用真实 LLM/MCP；结束清理自身用户和级联记录，迁移表保留。清理时断连可能留下演示数据。

M1～M5 数据库测试使用 Node Test Runner，经 `memory:test` 串行执行，不混入 Vitest；沿用 `.env` 加载与 `_test` 校验，没有测试库配置时明确失败，不计作跳过成功。可以使用独立 `TEST_POSTGRES_URL`，也可以用 `TEST_DB_NAME` 复用现有连接信息；后者要求测试库与业务库不同。M2 升级测试在测试库创建并清理独立 `m2_upgrade_` Schema，需要建 Schema 权限；最新迁移还需要 `pg_trgm` 扩展权限，见 [M4 接入](./postgres-history-retrieval.md)。M5 保持 v4 并增加删除、导出及维护验收，见 [M5](./postgres-memory-reliability.md)。建库 SQL 见 [M1 测试配置](./postgres-memory.md)。

离线用例覆盖实际 Runtime 协议、跨 Run ID、错误参数历史、状态回退、重复请求、取消、心跳失败以及迁移分支；还覆盖长会话保留、UTF-8 字节预算、游标重算、单轮大工具结果降级和被省略历史的协议校验。真实 SQL 用例增加 v1 数据保留、原子回滚故障、用户隔离、水位失效、级联删除以及大快照降级后的新连接恢复；重建 Pool 的恢复测试不等于 PostgreSQL 服务或进程强杀验收。

2026-10-21 已在专用测试库执行 `pnpm memory:test`：**23/23 通过**（M1 12 项、M2 11 项），失败、跳过均为 0。实际覆盖建表及版本迁移、v1 对话保留、新连接恢复、工具协议持久化、用户隔离、快照与回复原子回滚、水位失效、取消保留旧快照和级联删除。

以上为 M2 阶段专用测试库的真实 SQL、事务和新连接恢复记录。当前 Runtime、CLI 和网页的接入与验收见 [聊天界面](./chat-interface.md)；业务库迁移、备份恢复及 PostgreSQL 服务重启仍属于各自的验收范围。
