# PostgreSQL M3：用户画像与受限投影

## 本次范围

按源码包增量合并 M3 存储和投影，沿用现有 `.env`、`DB_*`/`DATABASE_URL`、连接池、查询期限、`TEST_DB_NAME`/`TEST_POSTGRES_URL` 和完整门禁。M3 引入 Schema **v3**；当前最新为 [M4 的 v4](./postgres-history-retrieval.md)，保留此前对 M1/M2/M3 的适配。

M3 提供显式读写 API 与低信任投影。当前 [聊天界面](./chat-interface.md) 已提供偏好确认、修改、遗忘和查看入口；B5 增加自然语言偏好草稿工具，仍须用户在消息卡确认才写入。已保存会话每轮加载当前画像，经 Runtime 的临时数据区提供给 ContextBuilder。投影不加入 system prompt、M2 快照或压缩摘要，没有自动提取或无确认的模型写入。

M1 保存对话内容及请求状态，M2 保存可续接的会话上下文；M3 保存用户明确确认、可以跨会话复用的结构化事实。M1/M2 中出现某句话，不会自动成为 M3 画像。身份和确认必须由可信应用入口提供，不能依据模型生成的 `approved` 字段、工具返回或历史摘要授权写入。

## 文件与表

| 文件                                                              | 职责                                                 |
| ----------------------------------------------------------------- | ---------------------------------------------------- |
| [profile/types.ts](../../src/memory/profile/types.ts)             | 画像类型、来源、输入规范化、大小限制、受限 JSON 投影 |
| [profile/rows.ts](../../src/memory/profile/rows.ts)               | PostgreSQL 字段到业务对象的转换                      |
| [profile/store.ts](../../src/memory/profile/store.ts)             | 创建、CAS 更新、读取、分页、遗忘、阻止标记和审计     |
| [profile/manager.ts](../../src/memory/profile/manager.ts)         | 根据可信用户身份，读取有界数据并渲染投影             |
| [migrations-m3.ts](../../src/memory/persistence/migrations-m3.ts) | v2 → v3 增量迁移，增加三张表及来源约束               |

| 表                          | 保存内容                                                 |
| --------------------------- | -------------------------------------------------------- |
| `user_profile_facts`        | 每个用户、类别、键的一份当前值，包含来源、版本和过期时间 |
| `user_profile_suppressions` | 已遗忘键的阻止标记，保留键、不保留事实正文               |
| `user_profile_audit`        | 创建、更新、遗忘的元数据与版本，不复制旧事实正文         |

数据库迁移追加版本记录，M3 按 1 → 2 → 3 逐步执行，当前完整迁移继续升级至 v4，各迁移均可重复调用。M3 给既有会话、消息增加复合唯一约束，以外键将消息来源绑定到同一用户和会话；原 M1/M2 数据保留。旧 M2 快照的格式 `version=1` 保持有效。M3 的事实 `version` 是每个画像键的 CAS 版本，与数据库 Schema 版本、M2 revision 分别计数。

## 显式存储调用链

```mermaid
flowchart TD
  A[可信应用取得用户身份与明确确认] --> B[store.put]
  B --> C[规范化输入，复制来源]
  C --> D[事务：锁定用户行]
  D --> E[验证真实用户消息来源或直接设置来源]
  E --> F[检查 expectedVersion]
  F --> G[写事实、清除阻止标记、写无正文审计]
  G --> H[提交后返回事实和新版本]
```

`MemoryPrincipal.userId` 由认证层或可信本机身份层决定。所有读写 SQL 都绑定该用户；`user_direct` 表示设置界面等可信入口已经取得用户确认，存储层不代替认证与审批。

支持类别：`communication`、`food`、`lifestyle`、`accessibility`、`other`。键采用稳定的 ASCII 标识符，正文最多 2048 个 JavaScript 字符，拒绝空白正文及不可安全 JSON 化的数据。键与类别应作为应用字段使用，避免把事实正文编码进键名。

```typescript
const profiles = new PgUserProfileStore(db);
const principal = { userId: authenticatedUserId };

// 可信应用已经获得这次保存的用户确认。
const fact = await profiles.put(principal, {
  category: "communication",
  key: "answer_style",
  text: "回答简洁，并给出一个例子",
  expectedVersion: 0,
  source: { kind: "user_direct" },
});

const updated = await profiles.put(principal, {
  category: fact.category,
  key: fact.key,
  text: "回答详细，先解释原理",
  expectedVersion: fact.version,
  source: { kind: "user_direct" },
});

await profiles.forget(principal, updated, updated.version);
```

`expectedVersion=0` 仅允许当前不存在该键时创建；修改和遗忘必须匹配当前版本，否则抛出 `ProfileConflictError`。用户行锁将同一用户的写入串行化；业务写入、阻止标记及审计处于同一事务，任一步失败全部回滚，不自动重试。

B5 的确认账本调用可选的后端事务参数 `put(principal,input,tx)` / `forget(principal,key,version,tx)`，使画像和卡片回执一并提交；未传 `tx` 时保持原有独立事务。`tx` 不属于工具参数。遗忘会清理相关偏好卡的正文，原聊天仍独立保留，详见 [B5](./core-services.md)。

### 与源码包相比修正的版本语义

源码包在删除再创建后把版本重置为 1，可能让旧版本更新命中新记录。本次使用该键的审计版本水位：首次创建 1，更新 2，遗忘后显式重新保存为 3。因来源会话删除而级联删除的事实，重新创建时也继续递增。审计元数据保留期间，旧实例持有的版本不会因重建重新有效。

### 来源与遗忘

- `user_message` 必须指定真实的 M1 用户消息，且会话属于当前用户；助手消息、其他用户的消息及不存在的消息均拒绝。
- 删除来源会话或消息时，依赖该来源的事实随外键级联删除；用户直接设置的事实独立保留。
- `forget()` 物理删除当前事实正文，保存阻止标记；未知键也可用版本 0 显式阻止，返回值表示本次是否删除了已有事实。
- 阻止标记供未来提取/建议流程检查；当前没有自动提取流程。显式确认后的新 `put(expectedVersion:0)` 可以重新启用该键并清除标记。
- 遗忘 M3 不会改写 M1 聊天记录或 M2 快照，也不表示备份、WAL 或副本中的旧字节立即清除。删除聊天记录与数据库保留策略属于各自管理范围。

## 跨会话读取与低信任投影

```typescript
const projection = await new UserProfileContextService(profiles).loadForAgent(principal, {
  maxFacts: 12,
  maxChars: 3000,
});
```

接口按用户读取，不需要 sessionId。默认最多选 12 条事实、投影 3000 字符；允许 1～50 条、256～16000 字符。先验证预算，再读取最多 `min(maxFacts * 3, 100)` 条候选，不进行无界扫描；候选不足以完整表示数据时返回 `truncated=true`。该标记同时写进发送给模型的 JSON，包括因为预算没有任何事实能够放入时，避免把“没有加载”误解为“用户没有偏好”。实际聊天入口进一步限制为 8 条、1800 字符。

过期事实默认不进入列表和投影；`get()` 与 `list({includeExpired:true})` 保留管理查看和修改能力。投影包含类别、键、正文及固定的低信任提示，文本按 JSON 转义，整体遵守字符预算。当前已通过每轮临时上下文接入模型请求；结构化数据边界不代表真实模型已完全抵抗提示注入，最终权限仍由 Policy、Executor 和可信确认决定。

## 配置与命令

沿用已配置的 `.env`，无需新增 API Key：

```powershell
# 业务库显式升级至最新 v4；不是测试命令
pnpm memory:migrate

# 仅专用测试库运行，使用合成画像，输出固定状态并清理自身演示用户
pnpm memory:smoke:m3

# 专用测试库的 M3 实际 SQL 验收
pnpm memory:test:m3

# 串行回归 M1～M5
pnpm memory:test

# 离线质量与 H5 门禁
pnpm release:check
```

Smoke 和数据库测试均先加载根目录 `.env`，再调用 `readTestDatabaseOptions()`；显式 `TEST_DB_NAME` 复用现有连接信息，或独立 `TEST_POSTGRES_URL` 优先。测试库名必须以 `_test` 结尾；没有测试配置时明确失败。升级验收会在测试库创建、清理 UUID 命名的独立 Schema，需要建 Schema 权限。

## 实际验证

M3 完成时在专用测试库执行 `pnpm memory:test`：**39/39 通过**（M1 12、M2 11、M3 16），失败和跳过均为 0。覆盖显式 v2 → v3 升级保留 M1/M2 数据、来源所有权与真实用户角色、并发 CAS、遗忘重建后的旧版本拒绝、审计故障原子回滚、过期过滤、跨会话读取及 M1/M2 内容保持。最新全量结果见 [M5 验收记录](./postgres-memory-reliability.md)。

[`tests/m3-profile.test.ts`](../../tests/m3-profile.test.ts) 将包内纯函数测试接入 Vitest，并增加严格 JSON 输入、来源复制、投影预算先验证、分页截断和零条可容纳事实等用例。[数据库用例](../../tests/integration/m3-postgres.integration.ts) 通过 Node Test Runner 单独运行。真实数据库验收与离线门禁分别执行，后者不会加载本机 `.env` 或连接 PostgreSQL。
