# PostgreSQL M5：记忆数据安全与可靠性

## 范围与结构

M5 增量接入源码包的可靠性模块，沿用现有 M1～M4、根目录 `.env`、连接池、事务、查询期限及专用测试库保护。**Schema 仍为 v4，没有 M5 数据迁移，也无需新增依赖。** 包内旧版 M1～M4 没有覆盖当前项目的快照校验、画像版本水位及规范化检索修正。

| 文件                                                                                               | 功能                                               |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [reliability/policy.ts](../../src/memory/reliability/policy.ts)                                    | 身份格式、批次、保留期与稳定错误码                 |
| [reliability/maintenance.ts](../../src/memory/reliability/maintenance.ts)                          | 账号事务删除、归档清理、过期租约中断、过期画像清理 |
| [reliability/export.ts](../../src/memory/reliability/export.ts)                                    | 同一 MVCC 快照下的用户数据导出                     |
| [reliability/integrity.ts](../../src/memory/reliability/integrity.ts)                              | 只返回计数和代码的一致性检查                       |
| [m5-smoke.ts](../../scripts/m5-smoke.ts)                                                           | 专用测试库的合成用户验证与清理                     |
| [inspect-memory.ts](../../scripts/inspect-memory.ts)                                               | 当前配置数据库的只读检查，不自动建表或修复         |
| [m5-backup.ts](../../scripts/m5-backup.ts)、[m5-restore-test.ts](../../scripts/m5-restore-test.ts) | Windows/Linux 原生 PostgreSQL 客户端命令           |
| [memory-backup-support.ts](../../scripts/memory-backup-support.ts)                                 | 连接适配、受控子进程、SHA256 与恢复目标保护        |
| [m5-backup.sh](../../scripts/m5-backup.sh)、[m5-restore-test.sh](../../scripts/m5-restore-test.sh) | 可在服务器运行的 Bash 备选入口                     |

这些是可信应用或后台运维接口，没有注册为 LLM 工具，也没有启用定时任务。身份来自认证入口，不能依据模型生成的 `userId`、历史内容或 `approved=true` 调用账号删除。认证、重新确认和导出下载权限由应用层负责；当前 CLI 的会话接入范围见 [M1](./postgres-memory.md)。

## 应用调用

```typescript
import { PgMemoryMaintenance } from "../../src/memory/reliability/maintenance.ts";
import { PgMemoryExporter } from "../../src/memory/reliability/export.ts";
import { PgMemoryIntegrityInspector } from "../../src/memory/reliability/integrity.ts";

// db 已连接并迁移到 v4；principal 来自可信认证入口。
const maintenance = new PgMemoryMaintenance(db);
const exporter = new PgMemoryExporter(db);

// 用户设置页：导出自己的数据，通过受控下载交付，不打印正文。
const data = await exporter.exportMyData(principal);

// 用户明确确认账号删除，应用确认外部执行任务已停止或完成对账后调用。
const receipt = await maintenance.purgeMyAccount(principal);

// 后台管理任务按需显式运行；以下两个方法作用于整个数据库。
const interrupted = await maintenance.interruptExpiredTurns(200);
const expiredProfiles = await maintenance.purgeExpiredProfiles(200);

// 当前用户的归档会话保留期；实际部署应先确定产品保留政策。
const deletedSessions = await maintenance.pruneArchivedSessions(principal, { days: 90, limit: 50 });
const report = await new PgMemoryIntegrityInspector(db).inspect();
```

代码展示独立接口，不表示导出、删除和维护应在同一用户请求中依次执行。

### 删除与清理

- `purgeMyAccount()` 在一个事务里锁定用户行、按 ID 锁定其会话，检查 pending Turn，再删除用户。外键级联清除 M1 会话/轮次/消息、M2 快照以及 M3 事实/阻止标记/审计；其他用户保留。返回删除数量。账号不存在报 `ACCOUNT_NOT_FOUND`，pending 时报 `ACCOUNT_HAS_PENDING_TURNS`，包括已经过期但尚未被回收的 pending。
- `pruneArchivedSessions()` 仅删除同一用户、状态 archived、`updated_at` 早于保留期、没有 pending 的会话。保留期 1～36500 天；批次默认 50，允许 1～500。按 owner→session 加锁，选中后再次检查 pending；会话删除也清除以其消息为来源的画像，画像审计版本水位继续保留。
- `interruptExpiredTurns()` 默认每批 200，允许 1～500；`SKIP LOCKED` 跳过其他工作者持有的 Turn，设为 interrupted 并清空租约，**不重放模型或工具**。有效租约不处理。
- `purgeExpiredProfiles()` 同样有批次上限，先按 M3 的 owner→profile 顺序锁定，跳过正在写入的用户，再删除仍已过期的事实。不新增遗忘阻止标记、不清除版本审计；用户之后明确重新保存时，版本继续递增。

账号删除和清理失败时整笔事务回滚，不自动重试。数据库锁不等于中止已经发出的外部请求；M5 只检查 M1 pending，尚未接入外部 Workflow 执行登记。账号删除也不删除备份、WAL、副本、导出文件、日志或此前发送给模型的数据，这些需要独立保留和清理策略。

### 用户导出

`exportMyData()` 在第一个 SELECT 前设置 `REPEATABLE READ READ ONLY`。会话、各状态轮次、可见消息、画像（含过期值）、阻止键和审计都来自同一数据库快照。并发写入不会使一次导出混入前后两种状态。

| 导出项目 | 最大条数 |
| -------- | -------: |
| 会话     |      500 |
| 轮次     |     2000 |
| 可见消息 |     4000 |
| 画像     |     1000 |
| 阻止键   |     1000 |
| 审计     |     5000 |

超限返回 `MEMORY_EXPORT_TOO_LARGE`，不返回裁掉部分内容的成功结果。导出不包含 M2 内部消息、连接凭据或租约所有者。它是面向用户的 M1/M3 数据导出，不是全库备份；目前按条数限制并一次性构建结果，没有流式导出或单独的序列化字节限额。

### 一致性报告

报告仅包含检查时间、`healthy`、固定检查代码、severity 和计数：

| 代码                         | 检查内容                                               |
| ---------------------------- | ------------------------------------------------------ |
| `COMPLETED_MISSING_MESSAGES` | completed Turn 缺少成对的用户/助手消息                 |
| `INVALID_PROFILE_SOURCE`     | 消息来源的用户、会话或角色不一致                       |
| `INVALID_CONTEXT_REVISION`   | 快照水位超过会话序号，或最后 Turn/助手消息水位绑定失效 |
| `EXPIRED_PENDING_LEASES`     | 尚未回收的过期 pending，warning                        |
| `STALE_AGENT_CONTEXTS`       | 已有更新的已完成消息，旧快照可回退 M1，warning         |

只有 error 计数大于 0 时 `healthy=false`；warning 仍需运维关注。检查不修复数据，不输出原文或用户 ID，也不替代 M2 读取时的完整消息协议校验。全库扫描受现有查询超时限制。

## 运行与配置

```powershell
# 仅专用测试库：合成用户的导出、检查和账号删除
pnpm memory:smoke:m5
pnpm memory:test:m5

# 全部真实数据库回归，顺序执行 M1～M5
pnpm memory:test

# 当前 DB_* / DATABASE_URL 指向的数据库，只读检查
# 该库须事先完成 v4 迁移；命令不会自动迁移
pnpm memory:inspect

# 离线工程验收与 H5 故障矩阵
pnpm release:check
```

Smoke 与集成测试加载 `.env`，使用显式 `TEST_DB_NAME` 或优先的 `TEST_POSTGRES_URL`，拒绝隐式使用业务库。M5 的全局清理测试只在专用 `_test` 库运行。Smoke 仅清理自身 UUID 用户，不执行全库清理，也不打印导出正文。

## 远程服务器的备份恢复

数据库可以位于远程服务器，本机只需安装与服务端版本兼容的 PostgreSQL 客户端工具。原生命令复用应用的 `DB_*` 或 `DATABASE_URL`，通过相同的 `pg` 解析连接配置；数据库密码通过子进程环境传递，不放在命令参数或日志中，其他模型 API Key 不传给客户端进程。

```dotenv
# 可选：已安装 pg_dump / pg_restore 的 bin 目录；留空时查 PATH
PG_BIN_DIR=C:/Program Files/PostgreSQL/17/bin
# 留空时默认项目根目录 backups/
MEMORY_BACKUP_DIR=
```

备份：

```powershell
# 备份当前业务配置指向的远程数据库，只读源库
pnpm memory:backup

# 练习时可备份已配置的专用测试库
pnpm memory:backup --test
```

生成唯一命名的 custom 格式 `.dump` 和绑定该文件名的 `.sha256`，格式检查通过后才发布归档。失败清理本次临时文件，不自动重试。默认 `backups/` 已加入 `.gitignore`；文件模式按 0600 创建，Windows 仍需使用目录 ACL 保护。文件没有自动加密，不提供定时上传、轮转或删除备份。

恢复演练前，请管理员在同一配置服务器上建立一个空库，例如 `silverlife_restore_test`，授权当前数据库账号建表和安装所需扩展。工具不会创建、删除数据库，也不会覆盖非空库。然后在本机 PowerShell 显式设置：

```powershell
$env:MEMORY_RESTORE_DB_NAME = "silverlife_restore_test"
$env:M5_RESTORE_ACK = "I_UNDERSTAND_THIS_IS_A_DISPOSABLE_RESTORE_TEST_DB"
$env:BACKUP_FILE = "D:/workspace/SilverLife/backups/实际生成的文件名.dump"
pnpm memory:restore:test
```

目标库名必须以 `_restore_test` 结尾，并与应用库不同。恢复沿用应用服务器连接，不使用 `TEST_POSTGRES_URL` 的另一个主机。检查 SHA256 和归档格式，并查询所有用户 Schema 的对象、函数、类型及非默认扩展；非空就拒绝。仅恢复可信来源归档，使用单事务、遇错退出，不传 `--clean` 或 `--create`。恢复后检查 Schema v4 和元数据完整性；这些检查不等于逐条验证原始数据，仍需按实际业务核对代表性对话及画像。恢复提交后若应用检查失败，数据已经写入演练库；脚本不会再次覆盖，需人工检查该库。

在远程 Linux 服务器执行的 Bash 备选入口使用服务器已配置的 `PGHOST/PGPORT/PGUSER/PGDATABASE/PGPASSWORD` 或 `.pgpass`，不自动加载项目 `.env`。设置 `BACKUP_DIR` 后执行 `bash scripts/m5-backup.sh`；恢复还须 `BACKUP_FILE` 和同一确认值。Bash 入口要求 `pg_dump/pg_restore/psql/sha256sum`，校验文件名和校验和，并拒绝用户 Schema 中已有对象的恢复库。当前项目未添加本地 PostgreSQL Docker 服务。

## 实际验收与待完成项

2026-10-21 已执行：

- `pnpm memory:test`：真实远程 PostgreSQL **67/67 通过**（M1 12、M2 11、M3 16、M4 10、M5 18），失败、跳过均为 0。
- `pnpm memory:smoke:m5`：通过，输出固定状态并清理演示用户。
- M5 离线测试覆盖身份/批次校验、六类导出限额、连接解析、恢复确认/库名保护、校验和篡改及非空目标拒绝；完整质量与故障门禁由 `pnpm release:check` 生成独立回执。

[真实 SQL 测试](../../tests/integration/m5-postgres.integration.ts) 包含跨用户隔离、M2 级联删除、删除后故障回滚、并发写入中的快照导出、保留期批次、锁定租约跳过、双工作者回收、画像并发锁与版本水位、各类一致性报告以及真实非空库的恢复拒绝。[离线策略测试](../../tests/m5-policy.test.ts) 和 [备份保护测试](../../tests/m5-backup.test.ts) 接入 Vitest。

**真实归档和恢复演练尚未通过验收**：本机未找到客户端工具，`pnpm memory:backup --test` 已实际返回 `POSTGRES_CLIENT_TOOLS_REQUIRED`；Docker 未运行，也未提供空恢复库。服务器已有数据库连接不能替代客户端工具。本机也没有 Bash，服务端 `.sh` 脚本未实际执行。需安装/指定客户端，或在具备工具的服务器执行后，再用空恢复库完成真实演练。当前没有对业务库执行清理或账号删除。

M5 存储模块不实现多人认证、外部任务取消、自动调度、备份加密与跨服务器保留策略。当前 [聊天界面](./chat-interface.md) 已提供本机用户的偏好管理、会话删除和 M5 导出入口；其他运维功能仍由可信应用明确调用，不由模型或历史内容触发。
