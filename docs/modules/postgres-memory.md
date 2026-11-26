# PostgreSQL M1 可见对话存储

## 当前接入范围

`src/memory/persistence/` 保存用户、会话、可见消息和请求状态；[`PersistentConversationService`](../../src/memory/manager.ts) 将一次对话组织为 `pending + 用户消息 → Agent → 终态 + 助手消息`。相同 `requestId` 的重复请求返回已有记录，不再次调用 Agent。Agent 仍通过既有 Runtime 和 ToolExecutor 执行工具。

M1 提供统一 `.env` 配置、连接池、建表入口和独立验证命令。[M2](./postgres-agent-context.md) 增加完整 Agent 消息和 ContextState 的原子持久化。当前 [聊天界面](./chat-interface.md) 配置数据库时默认创建保存会话，使用 M1/M2；新建对话仍可选择临时聊天。CLI 可通过 `AGENT_MEMORY=1` 接入；默认 CLI 和网页临时聊天继续使用进程内会话。Workflow Checkpoint 和写操作防重记录尚未接入数据库，异步 Store 经应用适配层接入，未直接替换同步 `SessionMemoryStore`。

`MemoryPrincipal.userId` 必须由可信的身份层提供，不能来自模型参数。实际用户的健康、情绪或住址等敏感内容不得在未授权时自动持久化；本模块的能力不代替身份认证与记忆授权。

## `.env` 配置

沿用项目根目录 `.env`，无需重新设置已有的数据库信息：

```dotenv
DB_HOST=localhost
DB_PORT=5432
DB_NAME=silverlife
DB_USER=silverlife_app
DB_PASSWORD="replace-with-your-password"
DB_POOL_MAX=10
DB_QUERY_TIMEOUT_MS=15000
DB_SSLMODE=disable
```

也可以设置 `DATABASE_URL=postgresql://...`。非空 `DATABASE_URL` 优先，此时忽略分散的连接字段和 `DB_SSLMODE`，TLS 使用 URL 中的选项。终端变量仍优先于 `.env`；空 `DATABASE_URL` 会回到 `DB_*`。配置入口见 [`config.ts`](../../src/memory/persistence/config.ts)。

| 配置                            | 默认值与约束                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------- |
| `DB_HOST`、`DB_NAME`、`DB_USER` | 使用分散配置时必填                                                                       |
| `DB_PORT`                       | 5432；整数 1～65535                                                                      |
| `DB_PASSWORD`                   | 可为空；值原样传递，不裁剪、不拼接 URL                                                   |
| `DB_POOL_MAX`                   | 10；整数 1～100，每个 Pool 的连接上限                                                    |
| `DB_QUERY_TIMEOUT_MS`           | 15000；整数 1～300000，设置服务端语句期限及稍晚的客户端查询期限                          |
| `DB_SSLMODE`                    | 可选 `disable`、`require`、`verify-full`；后两者均启用证书校验，未设置时沿用 pg 默认配置 |
| `TEST_DB_NAME`                  | 显式指定专用测试库，复用现有 `DB_*` 或 `DATABASE_URL` 的连接信息，不能与业务库同名       |
| `TEST_POSTGRES_URL`             | 可选独立测试连接，优先于 `TEST_DB_NAME`；库名必须以 `_test` 结尾                         |

密码中有 `#` 或首尾空格时，在 `.env` 中使用引号。分散配置中的 `@`、`:`、`/`、`%` 无需 URL 编码；如果使用 URL，用户名和密码须按 URL 规则编码。连接建立等待上限为 5 秒，空闲连接回收为 30 秒。SQL 参数与连接信息不写入检查输出；Trace 和 Eval 报告将数据库 URL、密码加入已有脱敏名单。

## 命令

在项目根目录运行：

```powershell
# 只执行 SELECT 1，不建表、不写入
pnpm memory:check

# 显式创建或升级 M1/M2/M3/M4，最新 Schema 为 v4
pnpm memory:migrate

# 建表并验证合成对话及 requestId 防重；最后清理自身的演示用户和记录
pnpm memory:smoke
```

迁移使用事务及 advisory lock，并记录版本；M1 表名为 `users`、`sessions`、`conversation_turns`、`conversation_messages`，M2 增加 `agent_context_snapshots`。应使用 SilverLife 专用数据库，避免与其他应用的同名表混用。`memory:smoke` 不调用真实 LLM，不读取已有会话，也不批量处理其他会话的过期状态；它保留迁移创建的表。如果数据库断连导致清理失败，可能留下以 `m1_smoke_` 开头的演示用户。

这些独立命令会访问真实数据库，未自动加入 `pnpm check` 或发布门禁；开启持久化的 CLI 和网页会按现有迁移幂等初始化数据库。

## 测试方法与边界

离线测试不加载本机 `.env`，也不建立数据库连接：

```powershell
pnpm exec vitest run tests/env.test.ts tests/memory-config.test.ts tests/memory-database.test.ts
pnpm check
```

配置测试覆盖优先级、特殊字符密码、端口/连接数/超时校验、测试库保护及日志脱敏；Driver 测试用 Fake Pool 验证单连接事务、回滚失败、提交结果不明时不重放、关闭幂等。它们不能替代 PostgreSQL 真实 SQL 验证。

真实集成测试使用单独命令：

```powershell
# 先在 .env 中设置 TEST_DB_NAME=silverlife_test，或提供独立的 TEST_POSTGRES_URL
pnpm memory:test:m1
```

[`m1-postgres.integration.ts`](../../tests/integration/m1-postgres.integration.ts) 使用 Node Test Runner，覆盖迁移幂等、会话 CRUD、用户隔离、请求防重、并发竞争、消息分页、过期租约、失败请求、级联删除和新连接恢复。测试创建并清理自身的合成用户；其中过期租约检查会扫描测试库的 pending 记录，因此不能与真实用户数据混用。命令要求显式配置 `TEST_POSTGRES_URL` 或 `TEST_DB_NAME`，拒绝覆盖 URL 路径中数据库名的 query 参数；仅配置业务库不启动测试。库名校验只是防误操作，不替代运维隔离。

如果报 `TEST_DATABASE_CONFIG_REQUIRED`，在 `.env` 中增加：

```dotenv
TEST_DB_NAME=silverlife_test
```

测试库必须先存在。若当前 `DB_USER` 没有建库权限，需要管理员执行下面的 SQL，将 `your_db_user` 换成 `.env` 中的实际数据库用户名：

```sql
CREATE DATABASE silverlife_test OWNER "your_db_user";
```

然后运行 `pnpm memory:test`。测试会在该库创建 M1/M2/M3 表及 M4 检索索引；升级用例还会创建、清理独立 Schema，M4 需要创建 `pg_trgm` 扩展，因此账号需要相应权限。配置 `TEST_DB_NAME` 只切换数据库名，密码、TLS、端口等沿用现有连接，避免重复填写密码。

`pnpm memory:test` 串行运行 M1～M5 和实际聊天 Runtime 数据库测试，单独验证 M1 可使用 `memory:test:m1`。Schema 仍为 v4。历史存储验收见 [M5](./postgres-memory-reliability.md)，最新应用验收见 [聊天界面](./chat-interface.md)。断连后的提交确认、真实备份恢复及公开部署按各自范围验收；离线门禁不会连接本机数据库。
