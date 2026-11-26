# B4 健康记录与就医准备

## 运行与体验

沿用根目录 `.env` 的模型与 PostgreSQL 配置，执行 `pnpm web`。在显式勾选保存的会话中可以输入：

- “帮我记录今天血压130/80 mmHg。”
- “记录昨天空腹血糖5.8 mmol/L。”
- “记录今天体重65公斤。”
- “记录昨天睡眠7小时。”
- “记录今天运动步数4500步。”
- “查看2026年10月1日至24日的血压记录和趋势。”
- “家庭血压怎样记录？复诊前需要准备什么？”
- “11月1日上午9点复诊，提前一小时提醒我。”

保存、修改、删除会生成**本条消息内的确认卡**；编辑后使用新版本重新核对，点击确认才写入正式记录。缺单位、日期或无法理解的读数应先澄清，不猜空腹、餐后或检查来源。时刻可缺省，保持“未注明时刻”；“刚刚/现在”采用应用提供的可信时间。普通健康聊天不自动生成档案。

聊天页顶部增加与日历、备忘录并列的**“健康记录”入口**，点击打开同页组件，首次默认查看最近30天的全部记录。可按血压、血糖、体重、睡眠、运动和日期范围筛选，分页加载、查看详情、纠错和删除；选择一种类型后可直接查看趋势。“通过对话添加”会返回聊天输入框，不会自动发送或保存。

详情、趋势与科普仍可在原消息内按需展开，没有单独业务页面。无论从顶部入口还是消息卡进入，修改和删除都经同一确认卡生效。打开、筛选、翻页、刷新和确认均通过现有 API，不调用模型。复诊等个人安排沿用 B1 日历和 B2 提醒，不增加健康专用调度；推送沿用默认隐藏敏感正文的通知方式。

## 数据与调用链

```text
用户请求 → AgentRuntime → Policy / ToolExecutor
  → createHealthRecord / updateHealthRecord / deleteHealthRecord
  → deferredApproval → AgendaService.createDraft → 消息内确认卡
点击确认 → 可信 API（CSRF、归属、版本）→ ToolExecutor
  → AgendaService.commitAction → health_records + action_requests 同事务提交
查询 → listHealthRecords / getHealthRecord / showHealthTrend
  → 绑定后端 owner 的 HealthRepository → 实际记录 / 消息内趋势组件
科普 → searchHealthKnowledge → 已核实的本地资料与官方出处
复诊提醒 → createCalendarEvent → 同一确认机制 → reminder_jobs → 原 Worker
```

| 代码                                                                                                     | 职责                                                         |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| [类型](../../src/domains/health/types.ts)、[规范化](../../src/domains/health/normalize.ts)               | 五类读数、明确单位、时间精度、来源与情境，不提供临床风险阈值 |
| [仓库](../../src/domains/health/repository.ts)                                                           | owner 限定、日期查询、分页、实际趋势分组                     |
| [资料](../../src/domains/health/knowledge.ts)                                                            | 本地审核条目、适用范围、来源更新与核对日期                   |
| [查询工具](../../src/tools/domain-tools/health.ts)、[共享写工具](../../src/tools/domain-tools/agenda.ts) | 接入原 Runtime、Policy、Executor 和结果预算                  |
| [迁移](../../src/domains/persistence/health.ts)、[共享服务](../../src/domains/agenda/service.ts)         | 业务 schema v4、确认账本、事务、CAS 和删除正文清理           |
| [组件](../../web/health.js)                                                                              | 记录编辑、实际数据表、SVG 趋势与来源卡                       |

Memory schema 仍为 v4，独立业务 schema 从 v3 升至 v4，应用启动时幂等迁移。`health_records` 与 M3 偏好、原聊天分开；不把所有健康数据自动注入每次模型请求。工具不接受 `userId`、自选 owner 或数据库地址。

修改带 `expectedVersion`；并发变化返回冲突，不覆盖新值。重复确认读回同一回执；取消、过期、未确认不会创建记录。删除记录同步清理关联确认卡的参数、修改前内容和预览，并从最新趋势消失。

## 趋势与预算

- 按指标查询，再按**单位、测量情境、来源和时区**分组，不把 kg 与斤、mmol/L 与 mg/dL、空腹与餐后混算。
- 日期范围最长366天；列表50条/页；趋势最多500条，超出时要求缩小范围，不能把截断后的图当完整历史。
- 列表接口 `GET /api/health/records?from=YYYY-MM-DD&to=YYYY-MM-DD` 不传 `metric` 时查询本人全部类型；传入指标时筛选该类型。按测量日期降序排列，使用归属校验后的记录游标翻页。趋势接口仍要求指定一种指标。模型查询工具保留必填指标约束。
- 曲线只读取已确认实际数值，不接受模型生成的点；横轴按测量日期及时刻排序、等距展示，不表示等长时间间隔。同日缺少时刻或相同时刻的记录仅列明细，避免猜测先后。
- `business_results` 只保存趋势的查询条件，展开时重新读取当前记录；不额外保存一份会过期的数值快照。原始备注通过详情查看，不复制到趋势 ToolResult。
- 沿用工具结果、单次运行和模型上下文的既有预算。资料匹配与图表计算都在本地完成，没有额外模型或 MCP 请求。

## 健康资料范围

本轮仅整理三组固定条目，中文摘要为项目归纳，带来源和适用范围：

- [NHS：Blood pressure test](https://www.nhs.uk/tests-and-treatments/blood-pressure-test/)：血压读数与记录准备。
- [CDC：Monitoring Your Blood Sugar](https://www.cdc.gov/diabetes/diabetes-testing/monitoring-blood-sugar.html)：血糖记录与测量情境。
- [NIA：How To Prepare for a Doctor’s Appointment](https://www.nia.nih.gov/health/medical-care-and-appointments/how-prepare-doctors-appointment)：复诊问题与携带资料。

这是2026-10-24核对的静态资料，**不会实时抓取或自动更新**。不匹配的问题返回“没有已核实资料”，不生成新出处。当前没有多个来源对同一临床指标做冲突裁决，也不返回个人诊断、治疗目标或药物剂量；超出资料范围时请用户咨询医护人员。本轮未增加 MCP。

## 隐私与数据管理

确认后的记录单独存入 PostgreSQL；M5 导出新增 `health.records`，账号删除通过 owner 外键级联清理并返回删除数量；完整性检查包含 `INVALID_HEALTH_RECORD`。过期未完成草稿沿用原清理机制。

**删除健康记录不等于删除原聊天。** 已保存对话及 M2 上下文可能包含用户原本输入或工具返回的健康文字，需按会话删除功能另行管理。已发送到模型的请求、用户导出文件和数据库备份也不会被这一次记录删除追溯收回。记录确认卡和详情提示记录与原聊天的不同范围。

## 验收

```powershell
pnpm exec vitest run tests/health.test.ts tests/llm-errors.test.ts tests/workflow-llm.test.ts
pnpm health:test
pnpm health:check
pnpm health:model:check
pnpm memory:test
pnpm release:check
```

`health:test` 使用专用 `_test` PostgreSQL，覆盖真实 Runtime 延后确认、取消、并发确认、版本冲突、最新趋势、删除清理、单位/情境/来源分组、越权、导出、完整性、账号删除及共享复诊提醒。`health:check` 使用现有 Playwright/本机浏览器、真实 Runtime 与测试数据库；模型为明确标记的合成 Provider，不依赖外部模型额度。覆盖消息内卡片、编辑、确认、趋势刷新、移动端、删除、出处与刷新恢复。测试只清理合成用户，截图输出到 `artifacts/b4-health/`。

实际自然语言模型效果取决于当前服务可用性。若遇免费额度暂停，可用 `pnpm llm:check` 检查固定错误码；这与存储、组件及离线门禁验证分开。

`health:model:check` 是显式的真实模型检查，使用当前 `.env` 的 LLM 与专用测试库，只创建合成用户，验证自然语言提记录、确认前零记录、确认保存、趋势查询及缺单位澄清；不连接 MCP / Embedding，结束清理合成用户。

### 2026-10-24 验收结果

- `pnpm health:test`：7/7 真实 PostgreSQL 用例通过，包括50条分页和501条趋势拒绝边界。
- `pnpm memory:test`：120/120 全量数据库用例通过；Memory schema 保持 v4，独立业务 schema 为 v4。
- `pnpm health:check`、`pnpm planning:check`、`pnpm web:check`：真实浏览器检查通过；健康记录入口覆盖类型/日期筛选、详情修改删除、趋势、添加输入引导和刷新恢复。移动端组件无需横向滚动，查看与确认无模型调用。
- `pnpm llm:check`、`pnpm health:model:check`：当前真实模型检查通过；这不代表全部健康问题的模型质量已获验证。
- 工程与 H5 五阶段要求完整执行 `pnpm release:check`；门禁报告记录各阶段及源码指纹，不能替代真实设备推送验收。
