# B1：计划、备忘录、确认卡与日历

## 当前功能

B1 已实现，功能入口仍是原聊天窗口：

- Agent 可提出创建、修改、删除计划、备忘录和日记，读取本人记录及节假日。
- 写入先产生持久化确认卡；可以编辑、确认、取消和刷新状态。一轮 Agent 回答结束后仍可操作。
- 确认卡嵌入发起操作的助手消息；确认后仍留在该消息内。刷新、重启和加载旧消息时，通过已有 `request_id`、对话轮次及消息 ID 恢复归属。从日历详情发起的修改、删除会生成一条独立的操作消息。
- 卡片编辑增加版本，旧按钮不能批准新参数；重复确认读回同一业务回执。
- 顶部“日历”打开月历和每日计划；“备忘录”打开查询列表。点击记录可查看详情、申请修改或删除。
- 业务数据和待确认卡可以跨程序重启恢复，删除聊天保留独立保存的计划与备忘录；删除聊天会撤销该会话下尚未确认的草稿。
- 2026 年中国大陆放假与调休数据已按官方通知核对，其他年度显示未核实。

B2 已接入到期提醒、有限重复计划与浏览器推送，启动和配置见 [提醒模块](./reminders.md)。现有 `createReminder` 仍为 CLI 内存演示工具；正式网页使用日历计划的持久提醒。

## 启动与使用

沿用根目录 `.env` 的数据库及模型配置：

```powershell
pnpm web
```

打开 `http://127.0.0.1:3210`，在已保存的会话里输入：

```text
我想下周日去北海公园游玩。
帮我保存一条备忘录：出门带水和帽子。
帮我记一篇今天的日记：下午和朋友散步，很开心。
查看我下周的计划。
```

点击确认卡“编辑”核对日期、时刻和内容，再确认保存。没有具体时间时按当天计划保存。已有记录的详情中可以提出修改、删除；依然需要确认卡，不会立即写入。

默认时区为 `Asia/Shanghai`，可设置 `WEB_TIME_ZONE`。模型收到应用提供的时间上下文；日期换算在服务端完成，不使用模型猜出的“今天”。

打开已配置数据库的应用时会幂等检查业务迁移。也可显式运行：

```powershell
pnpm agenda:migrate
```

它先检查 M1～M5 基础迁移，再检查业务 schema（B1 为 v1，B2 升级至 v2）；Memory schema 仍为 v4。没有修改实际 `.env`，无需增加 MCP。

可用 `WEB_DEMO_MODE=1` 体验离线规则模型的计划 / 备忘录卡片；该模式仍会把用户确认的业务数据存入所配置数据库，演示模型不代表真实模型质量。

## 调用链

```mermaid
sequenceDiagram
  participant U as 聊天
  participant R as Runtime / ToolExecutor
  participant A as ChatApplication
  participant S as AgendaService
  participant DB as PostgreSQL
  U->>R: 日期与活动 / 备忘录
  R->>R: Policy + 参数校验
  R->>A: 受信任的 deferredApproval
  A->>S: 规范化、核对原文日期、创建草稿
  S->>DB: action_requests，尚无正式计划
  R-->>U: pending_confirmation + 确认卡
  U->>A: 编辑 / 确认当前版本
  A->>R: 可信授权绑定动作 ID、参数与版本
  R->>S: 实际写工具提交动作
  S->>DB: owner 锁、CAS、业务写入、幂等回执同一事务
  A-->>U: 真实结果，无需再调用模型
```

## 文件职责

| 文件                                                                     | 职责                                          |
| ------------------------------------------------------------------------ | --------------------------------------------- |
| [agenda/types.ts](../../src/domains/agenda/types.ts)                     | 业务对象、草稿、回执和错误                    |
| [agenda/time.ts](../../src/domains/agenda/time.ts)                       | 日期、时刻、时区、DST 歧义和范围校验          |
| [agenda/service.ts](../../src/domains/agenda/service.ts)                 | 归属、预览、CRUD、事务、版本、防重与草稿清理  |
| [persistence/migrations.ts](../../src/domains/persistence/migrations.ts) | 独立业务迁移与锁                              |
| [domain-tools/agenda.ts](../../src/tools/domain-tools/agenda.ts)         | 模型工具与 Schema；实际执行仍由 Executor 调用 |
| [chat-application.ts](../../src/app/chat-application.ts)                 | 绑定用户与时间、生成卡片、确认 API 的可信协调 |
| [chat-server.ts](../../src/app/chat-server.ts)                           | 受保护 API、SSE 组件事件和静态资源白名单      |
| [web/agenda.js](../../web/agenda.js)、[agenda.css](../../web/agenda.css) | 确认卡、日历、记录详情与编辑                  |
| [CN-2026.json](../../data/holidays/CN-2026.json)                         | 可审查的官方年度日期数据                      |

业务表为 `agenda_events`、`notes`、`action_requests`，所有个人数据绑定 `users`。操作来源会话删除时只清空来源引用；账户删除时级联清理业务表。

M5 导出包含已安装的业务数据，账户删除回执增加对应计数，完整性检查增加业务元数据检查。`PgMemoryMaintenance.pruneExpiredAgendaDrafts` 为显式后台清理接口，不是模型工具；清理取消 / 过期草稿正文，保留已完成操作的必要防重回执。删除正式记录时同时清理相关操作卡中的正文副本；原聊天文本仍独立保留。

## 时间与使用边界

- 支持今天、明天、后天、本周 / 下周 / 下下周的星期、明确年月日、下个月指定日；含糊的“周日”要求澄清。
- “下周日”按周一开周计算，确认卡始终显示实际日期；缺时刻不自动选择九点等默认值。
- 日期型使用本地日期，定时型同时保留 IANA 时区与 UTC 时刻；不存在或有歧义的 DST 时刻不静默选择。
- 新建计划不接受已经过去的开始时刻；备忘录与日记可关联历史日期。跨日日期型结束日不包含在计划范围。
- B1 需要保存会话和已配置数据库；临时聊天不会隐式创建业务存储会话。
- 每人最多 100 条未过期待确认操作；草稿有效期 10 分钟。查询有分页与范围限制，日历单次最多 100 项、备忘录 50 项，均提供继续读取入口。
- 节假日只读文件在进程内校验缓存，日历显示来源和覆盖年份。改动年度数据需按官方通知复核并重启应用；不会自动从网络抓取调休。
- 当前等待中的 Workflow 可通过输入区“先处理这件事 / 继续原任务”选择本轮处理方式。完整持久化多任务管理仍属 B3。
- 浏览器读写组件使用固定 DOM 文本模板，未接收模型 HTML；敏感记录和确认卡正文不进入 Trace。
- 本机仍采用固定用户；B2 增加可选个人账号的 HTTPS 部署、持久登录与独立后台 Worker，见提醒模块。

年度数据依据：[国务院办公厅关于 2026 年部分节假日安排的通知，北京市政府转载](https://www.beijing.gov.cn/cs/gncs/zcwj/202603/t20260327_4568275.html)。

## 验证命令

```powershell
pnpm exec vitest run tests/agenda-time.test.ts tests/deferred-approval.test.ts tests/chat-server.test.ts
pnpm agenda:test
pnpm agenda:check
pnpm memory:test
pnpm web:check
pnpm check
pnpm release:check
```

`agenda:test` 使用真实专用 `_test` 数据库。`agenda:check` 使用脚本模型、真实 Runtime / Policy / Executor、测试数据库和已安装 Edge/Chrome；支持 `WEB_BROWSER_PATH`。验证完成清理自身合成用户，截图保存在忽略的 `logs/agenda-check/`。

浏览器验收覆盖计划编辑确认、取消、备忘录 CRUD、官方日期与未知年份、过期、重复提交、卡片和业务数据跨服务重启恢复。所有真实服务或模型验证都应与脚本测试结果区分。

2026-10-23 验证结果：B1 数据库集成 **11/11**，全量 `memory:test` **82/82**，浏览器 `agenda:check` 与原有 `web:check` 通过。离线发布门禁包含完整 `pnpm check` 与 H5 **138/138** 故障契约。另有一次真实模型＋专用测试库验证生成正确日期的待确认卡，确认前正式计划数为零；该次使用全部本地工具可见的装配，没有验证新的在线工具发现质量或连接真实 MCP。
