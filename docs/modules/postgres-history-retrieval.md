# PostgreSQL M4：跨会话记忆检索

## 已完成范围

增量合并 M4 源码包中的只读检索服务，复用 M1 对话、M3 当前画像、现有 `.env` 配置及测试库保护。数据库 Schema 升级至 **v4**。没有新增依赖、API Key、Embedding 或 LLM 请求。

M4 提供应用可调用的检索和投影接口，当前已接入 [聊天入口](./chat-interface.md)。网页由“参考以前的对话”明确开启本轮召回；开启数据库记忆的 CLI 使用 `/recall 问题`。资料经每次 Run 的临时低信任数据区进入 ContextBuilder，不能伪装成当前用户发言、系统指令或写工具授权，也不追加进 M2 消息快照或摘要。

| 文件                                                              | 职责                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------ |
| [retrieval/types.ts](../../src/memory/retrieval/types.ts)         | 结果类型、中英文分词、LIKE 转义、预算和低信任 JSON 投影      |
| [retrieval/retriever.ts](../../src/memory/retrieval/retriever.ts) | 用户隔离的 PostgreSQL 查询、画像匹配、历史排序及最近发言浏览 |
| [retrieval/manager.ts](../../src/memory/retrieval/manager.ts)     | 分开提供默认画像读取与显式历史召回                           |
| [migrations-m4.ts](../../src/memory/persistence/migrations-m4.ts) | v3→v4 扩展与检索索引迁移                                     |
| [m4-smoke.ts](../../scripts/m4-smoke.ts)                          | 专用测试库的合成数据端到端验证                               |

## 调用过程

```mermaid
flowchart TD
  A[可信应用提供已认证的 principal] --> B{此次操作}
  B -->|loadDefaultProfile| C[M3 当前未过期画像]
  C --> D[画像预算内的低信任投影]
  B -->|用户明确要求回忆历史后 recallHistory| E[校验查询及预算]
  E --> F[M3 当前画像匹配]
  F --> G[M1 同一用户已完成的 user 发言]
  G --> H[关键词命中数优先 时间次之]
  H --> I[有来源的检索结果及受限 JSON 投影]
```

身份由可信应用提供，不能使用模型参数中的 `userId`。服务不会自行判断自然语言是否已经授权历史检索；应用负责在用户明确要求回忆时调用 `recallHistory()` 或 `listRecentUserHistory()`。

```typescript
import { PgUserProfileStore } from "../../src/memory/profile/store.ts";
import { UserProfileContextService } from "../../src/memory/profile/manager.ts";
import { PgCrossSessionMemoryRetriever } from "../../src/memory/retrieval/retriever.ts";
import { CrossSessionMemoryService } from "../../src/memory/retrieval/manager.ts";

// db 是已连接并完成迁移的 PgMemoryDatabase。
// principal 来自已认证的应用入口，activeSessionId 是该用户的当前会话。
const profiles = new PgUserProfileStore(db);
const retriever = new PgCrossSessionMemoryRetriever(db, profiles);
const memory = new CrossSessionMemoryService(new UserProfileContextService(profiles), retriever);

const defaults = await memory.loadDefaultProfile(principal, { maxFacts: 8 });

// 用户明确要求“以前说过哪些清淡菜”后调用。
const { result, projection } = await memory.recallHistory(principal, "清淡菜", {
  excludeSessionId: activeSessionId,
  maxProfiles: 8,
  maxHistory: 4,
  maxChars: 3200,
});

// 用户明确要求“上次聊过什么”，没有具体关键词时，显式浏览最近发言。
const recent = await retriever.listRecentUserHistory(principal, {
  excludeSessionId: activeSessionId,
  limit: 10,
});
```

`result.history` 保留原始用户发言及 `sessionId/messageId/turnId/createdAt/matchedTerms/score`；`projection.content` 是加低信任说明的 JSON 数据。`score` 是启发式排序分数，不是概率或事实可信度。投影仅代表这次读取时的结果，不会修改数据库。

## 检索与预算

| 项目         | 默认与上限                                                                    |
| ------------ | ----------------------------------------------------------------------------- |
| 查询         | 非空、最多 256 个 UTF-16 单元，拒绝 NUL                                       |
| 词项         | NFKC 规范化、英文小写、中日韩汉字 2/3 字短语，过滤常见泛词；最多 16 项        |
| 画像候选     | 最多 5 页，每页 100 条，仅未过期画像                                          |
| 历史候选     | PostgreSQL 筛选、按命中数及时间排序后，最多返回 200 条候选                    |
| 检索输出     | 默认画像 8 条、历史 5 条；分别允许 0～30、0～20，0 跳过该类查询               |
| 最近发言浏览 | 默认 10 条，允许 0～30                                                        |
| 召回投影     | 默认 3600 字符，允许 256～16000，含说明和 JSON 开销                           |
| 历史摘录     | 最多取开头 360 个 UTF-16 单元；不切断 Emoji 代理对，截短时带 `quoteTruncated` |

默认画像接口沿用 M3 的 `maxFacts/maxChars`，与召回接口的数量默认值分别配置。

预算在读取数据库前验证。结果按整条加入投影，容纳不下则省略该条，保证 JSON 完整；历史摘录短于原文时有明确标记。`profilesTruncated/historyTruncated` 表示还有候选或画像页未返回，投影的 `truncated` 还包括数量、字符限制和摘录截短，并直接包含在模型可见的 JSON 中。原始 `result` 不受投影字符预算控制，应用应向模型提供受限投影，而不是直接序列化整个原始结果。

ContextBuilder 对临时记忆还会执行模型输入预算检查：先尝试画像与召回资料，超限时先省略召回资料、保留可容纳的当前画像。仍然放不下时省略临时记忆；如果旧摘要本身阻塞当前完整轮次，也允许本次省略摘要，但不改写保存的摘要。系统提示、当前用户消息和当前完整工具调用链始终不能被部分截断。这些判断不增加 LLM 请求。

SQL 使用绑定参数并转义 LIKE 的 `%`、`_`、`\`。数据库筛选和 JavaScript 匹配都使用 NFKC，全角英文与半角查询保持一致。所有历史查询先在 SQL 中绑定会话所有者，只检索 `completed` Turn 的 `role=user,source=user` 消息；失败、取消、中断、pending 和 assistant 消息不参与。可选排除当前会话；未传时也可包含当前会话。归档会话仍可被其所有者检索，删除来源会话后记录通过级联删除消失。

## 与 M3 遗忘的关系

`loadDefaultProfile()` 只读当前有效画像，不查询历史。`forget()` 后该事实不会由历史检索自动重建，M3 的阻止标记和版本水位继续有效。

M3 遗忘不等于删除 M1 原始聊天。用户主动要求查看旧对话时，历史中仍可能出现已经过时或已遗忘的偏好；返回值标为历史证据，不能据此恢复当前画像。删除原始聊天应调用 M1 的会话删除接口；数据库备份保留策略另行管理。

## 数据库迁移与配置

沿用根目录 `.env` 中的 `DB_*` 或优先的 `DATABASE_URL`，没有新增配置项。

```powershell
# 显式升级业务库至 v4；按部署需要执行
pnpm memory:migrate

# 专用 _test 数据库的 M4 合成数据验证
pnpm memory:smoke:m4
pnpm memory:test:m4

# M1～M5 串行数据库回归（Schema 仍为 v4）
pnpm memory:test

# 离线质量与 H5 全量故障门禁
pnpm release:check
```

M4 在同一事务和 advisory lock 内创建 `pg_trgm` 扩展及 `normalize(content,NFKC)` 的部分 GIN 索引，只索引用户来源发言。扩展的 operator class 按实际扩展 Schema 定位，支持扩展已安装在其他 Schema、测试表使用独立 search_path 的情形。M1/M2/M3 迁移可识别 v4 并跳过，未知更高版本仍拒绝。M2 快照格式 `version=1`、snapshot revision 和 M3 画像 CAS 版本不变。

部署要求 PostgreSQL UTF8、支持 `normalize()`，并允许安装 `pg_trgm`、创建索引；也可由管理员先安装扩展。迁移使用普通 `CREATE INDEX`，构建期间会阻塞该表写入，大表需要维护窗口。两字短词可能无法从 trigram 索引获得明显收益；200 条候选上限限制返回量，不等于只扫描 200 行，查询仍受现有数据库 statement timeout 约束。

Smoke 和集成测试通过 `readTestDatabaseOptions()` 使用显式 `TEST_DB_NAME` 或 `TEST_POSTGRES_URL`，测试库必须以 `_test` 结尾。Smoke 创建 UUID 合成用户，最后只清理该用户数据，输出固定状态，不打印画像正文、真实会话或连接凭据。升级测试使用并清理独立 UUID Schema。

## 验收记录与局限

M4 完成时，2026-10-21 已实际执行：

- `pnpm memory:test`：**49/49 通过**，M1 12、M2 11、M3 16、M4 10，失败和跳过均为 0。
- `pnpm memory:smoke:m4`：通过。
- 离线定向测试：M4 与数据库 Driver 共 **28 项通过**；完整发布结果由 `pnpm release:check` 生成独立回执。

最新全量验收见 [M5 记录](./postgres-memory-reliability.md)。M5 继续复用本模块，账号删除与保留期清理会通过 M1 外键级联删除来源发言，M4 查询不保留独立缓存。

[离线用例](../../tests/m4-retrieval.test.ts) 覆盖分词、SQL 通配符转义、截断标记、预算前置校验、分页有界、异步身份固定、默认不读历史及注入文本的 JSON 数据化。[真实数据库用例](../../tests/integration/m4-postgres.integration.ts) 覆盖迁移幂等、v3 升级保留 M1/M2/M3、用户隔离、状态过滤、删除来源、遗忘与过期、全角匹配、SQL 字面量及排序。数据库测试不混入离线 Vitest，也不静默跳过缺失测试配置。

当前是关键词匹配，不能保证理解同义改写；没有向量检索、自动画像提取或新的模型请求。查询是多次只读操作，不提供跨画像与对话表的一致快照；并发修改可能使本次结果稍旧。历史关键词检索没有游标分页，长发言的开头摘录也可能未包含后面的命中词；需要全文时由可信应用通过 M1 获取来源消息。未进行大规模性能或数据库服务重启验收；Runtime、CLI 和网页的最新应用验收见 [聊天界面](./chat-interface.md)。
