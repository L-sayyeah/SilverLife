# SilverLife 项目知识导航

仅阅读与当前任务相关的文档。项目真实代码与测试须和文档交叉核对。

| 当前任务                     | 首选文档                                                                  |
| ---------------------------- | ------------------------------------------------------------------------- |
| 理解产品与用户               | [产品愿景](./product/vision.md)                                           |
| 选择第一版范围               | [MVP 交付范围](./product/mvp.md)                                          |
| 设计五个核心功能与对话组件   | [Agent 核心功能设计](./design/core-services-v1.md)                        |
| 逐步实施日历、提醒与核心业务 | [核心功能实施步骤与验收](./plans/core-services-v1.md)                     |
| 规划意图识别与路由评测       | [路由策略与600条可复用场景](./plans/intent-routing-v1.md)                 |
| 使用与验证统一意图路由       | [规则、按需LLM、工具预加载与对比评测](./modules/hybrid-intent-routing.md) |
| 调整系统分层                 | [实际与规划架构](../ARCHITECTURE.md)                                      |
| 健康科普与安全               | [健康咨询需求](./requirements/health.md)                                  |
| 交流与陪伴                   | [情感陪伴需求](./requirements/companion.md)                               |
| 菜谱与兴趣生活               | [生活丰富需求](./requirements/lifestyle.md)                               |
| 社区活动                     | [社区活动需求](./requirements/community.md)                               |
| 理解工程技术取舍             | [ADR-0001](./decisions/0001-foundation.md)                                |
| 上下文信任边界与工具结果预算 | [ADR-0002](./decisions/0002-context-hardening.md)                         |
| 修改已有文本模块             | [normalizeQuery 模块说明](./modules/normalize-query.md)                   |
| 规划跨模块任务               | [执行计划模板](./plans/TEMPLATE.md)                                       |
| 验证文档导航效果             | [H1 上下文验收任务](./evals/context-navigation.md)                        |
| 评估产品与工程投入是否失衡   | [产品与 Harness 平衡建议](./plans/product-harness-balance.md)             |

H3 集成设计：[Skill、Workflow 与会话协调](./design/H3.4-skill-workflow-integration.md)。

H3.4 当前实现：[Harness、LLM 节点、Checkpoint 与记忆分层](./design/H3.4-harness-workflow-memory-v2.md)。

H4 Runtime 工具搜索与动态加载：[配置、常驻工具、预算与验证](./modules/tool-discovery.md)。

H4.4 工具发现与调用评测：[数据集、三组对照、指标、离线/真实运行](./modules/tool-discovery-evaluation.md)。

回答与 Harness 质量：[程序规则、LLM 评分、人工抽查闭环](./modules/answer-quality-evaluation.md)。

适老表达与场景提示词：[共用原则、路由组合、内部提取与验收](./modules/elder-friendly-prompts.md)。

CLI Trace 日志：[文件路径、JSONL 格式、查看与关闭](./modules/trace-logging.md)。

配置与启动：[根目录 .env、终端覆盖、模型与 MCP 配置](./modules/configuration.md)。

PostgreSQL M1：[数据库配置、可见对话存储、迁移与独立验证命令](./modules/postgres-memory.md)。

PostgreSQL M2：[完整 Agent Context、原子提交、恢复回退与验收](./modules/postgres-agent-context.md)。

PostgreSQL M3：[用户确认的结构化画像、来源、版本更新、遗忘与受限投影](./modules/postgres-user-profile.md)。

PostgreSQL M4：[跨会话关键词检索、来源追溯、历史召回边界与验收](./modules/postgres-history-retrieval.md)。

PostgreSQL M5：[导出、删除、保留期、租约回收、一致性检查与备份恢复](./modules/postgres-memory-reliability.md)。

聊天界面与运行时记忆接入：[启动网页、会话保存、记忆管理、审批与调用链](./modules/chat-interface.md)。

当前结果衔接：[Workflow 交接、MCP 结果引用、按需读取及恢复边界](./modules/session-result-memory.md)。

B1 日历与备忘录：[Agent 工具、确认卡、时间解析、持久化、节假日与验收](./modules/agenda.md)。

B2 到期提醒与推送：[后台 Worker、通知中心、浏览器设备、个人 HTTPS 登录与真实验收](./modules/reminders.md)。

B3 菜谱与出行：[真实菜谱/菜单/营养、展开路线、持久 Workflow、任务切换与确认保存](./modules/planning.md)。

B4 健康记录：[确认保存、查询纠错、实际趋势、可靠科普与复诊提醒](./modules/health.md)。

B5 综合交互：[普通聊天、自然语言回忆、偏好确认、组合任务评测与真实试用步骤](./modules/core-services.md)。

H5.1 Runtime 可靠性：[故障注入矩阵、超时、消息恢复与独立验收](./modules/runtime-reliability.md)。

H5.2 工具与策略安全：[执行前拒绝、未知写入防重、审批隔离与 MCP 故障矩阵](./modules/tool-policy-safety.md)。

H5.3 工作流与记忆可靠性：[Checkpoint 边界、CAS 并发恢复、提交确认与会话隔离](./modules/workflow-memory-reliability.md)。

H5.4 上下文与提示注入：[角色校验、低信任数据、Skill/MCP 注入矩阵与权限验收](./modules/context-injection.md)。

H5.5 可观测性与发布门禁：[Trace 边界、138 项综合故障矩阵、一键验收与 CI 证据](./modules/release-gate.md)。

Harness 消融实验：[30 条任务、5 组对照与结果解读](./modules/harness-ablation.md)。

P1 目录计划：[最小 Agent Runtime](./plans/P1-mini-agent-runtime.md)。

## 读取原则

高德 MCP 的配置、真实 Schema、返回预算和 CLI 验收见 [高德 MCP 接入](./modules/amap-mcp.md)。

菜谱查询、人数推荐与一周菜单规划见 [HowToCook MCP 接入](./modules/howtocook-mcp.md)。

食材营养查询与比较见 [USDA MCP 接入](./modules/usda-mcp.md)。

1. 首先确认用户需求及其所属业务域。
2. 读取对应需求文件，再定位当前架构与相关源码/测试。
3. 对技术选择有疑问时才阅读相应 ADR。
4. 优先以实际代码与可执行测试核验已实现行为。
5. 如缺乏实时可信来源，不得把演示或模拟数据当成真实信息。
