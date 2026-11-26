# SilverLife 系统架构（区分现状与计划）

## 当前已实现（H0）

- 本机 Node.js 24 + pnpm 10 + TypeScript 工程环境；按锁文件安装依赖。
- `src/index.ts`：TypeScript 示例程序入口。
- `src/normalize-query.ts`：基础字符串空白归一化。
- `tests/normalize-query.test.ts`：上述函数的单元测试（最终是否通过须以实际测试结果为准）。
- 类型、静态检查、格式检查、构建与测试相关脚本（以 `package.json` 实际配置为准）。

## H1 增加的能力

- `AGENTS.md`：项目开发规则与知识入口。
- `docs/index.md`：按任务导航的知识索引。
- `docs/product/`：产品定位、MVP 范围及非目标。
- `docs/requirements/`：四类老年人生活场景的需求与验收约束。
- `docs/decisions/`：关键设计决策。
- `docs/modules/`：已实现模块的接口与行为契约。
- `docs/plans/`：复杂任务计划模板。
- `scripts/check-docs.ts`：最小本地文档链接检查器。

## P1 已实现的局部能力

- `src/agent/runtime.ts`：调用注入的模型提供方、执行工具调用、维护本次运行消息并限制模型调用次数。
- `src/agent/context.ts`、`src/agent/compaction.ts`：按估算的输入预算选择完整对话轮次，并可将较早轮次压缩成摘要；摘要作为低于系统指令的背景消息传给模型。估算值不等同于模型实际 Token 数。
- `src/llm/openai-compatible.ts`：Chat Completions 兼容模型适配器，转换消息和工具定义，校验模型响应。
- `src/app/cli.ts`：使用环境变量配置模型，提供进程内终端会话和写工具确认提示；仅在运行成功后保留会话历史、压缩状态与工具加载集合，`/reset` 同时清空会话状态。
- `src/tools/registry.ts`：工具注册、参数校验与统一执行结果。
- `src/tools/executor.ts`：解析模型工具调用，查找并执行已注册工具，返回工具消息；未知工具、无效 JSON、参数错误和执行异常有明确失败结果。单工具结果采用字符上限，超限时返回有效 JSON 和截断标记；Runtime 另限制本次运行的累计工具结果长度。
- `src/policy/engine.ts`、`src/policy/approval.ts`：按工具名、读写性质和启用状态做默认拒绝的策略判断；有审批处理器时，Runtime 可向模型提供需审批的写工具，Executor 仅在明确批准后执行，并发出不含工具参数的审计事件。CLI 登记只读的 `searchRecipes` 和需终端确认的 `createReminder`。
- `src/tools/recipes.ts`：使用内置演示菜谱进行食材搜索。
- `src/tools/reminders.ts`：演示创建提醒，仅写入当前进程内存；不会设置系统提醒或发出通知。
- `tests/agent-runtime.test.ts`、`tests/tool-executor.test.ts`、`tests/openai-compatible.test.ts`：最小循环、工具执行和适配器的正常及失败路径测试。

## H2.4 项目级可执行约束

| 编号    | 检查内容                                   | 错误码                  |
| ------- | ------------------------------------------ | ----------------------- |
| ARCH-01 | 禁止指定的模块依赖方向                     | `ARCH_DEPENDENCY`       |
| ARCH-02 | 禁止在 ToolExecutor 外直接调用 `.invoke()` | `TOOL_EXECUTION_BYPASS` |
| ARCH-03 | 关键测试文件必须存在                       | `REQUIRED_TEST_MISSING` |

`scripts/architecture-rules.ts` 使用 TypeScript AST 检查依赖方向：`policy` 不得依赖 `agent/tools/llm/app`，`tools` 不得依赖 `llm/app`，`agent` 和 `llm` 不得依赖 `app`。其他方向目前不限制，现有 `llm/provider.ts` → `agent/types.ts` 合法。

除 `src/tools/executor.ts` 外，`src/` 中直接调用 `.invoke()` 或 `["invoke"]()` 会触发检查。静态规则无法识别所有动态别名或反射调用，也可能对同名方法误报；工具安全仍由运行时策略与审批保证。

`scripts/check-architecture.ts` 扫描 `src/` 并检查关键测试文件是否存在，包括 H5 各阶段矩阵及门禁测试；`pnpm arch:check` 已接入 `pnpm check`。CI 通过 `pnpm release:check` 运行完整 check 和故障矩阵；若要阻止合并，还需在仓库分支保护或 Ruleset 中把 `check` job 设为必需检查。

## H3.3 固定步骤工作流

- `src/workflow/types.ts`、`src/workflow/runner.ts`：定义步骤、状态与输出 Schema 和 JSON 快照；支持等待、按 runId/revision 恢复、取消、非法跳转检查及独立预算。State/Output 必须通过运行时 Schema 与 JSON 序列化校验。
- `src/workflow/recipe.ts`：LLM 提取食材/偏好 → 缺信息时等待 → 工具查询 → LLM 选择 → 校验菜名来自实际查询结果。提取实体须有用户原文依据；已确认业务字段优先。菜谱仍为本地演示数据。
- Step 注入 `services.llm/tools/trace`；业务工具通过真实 `ToolExecutor`，沿用 Policy、审批、超时和结果预算。原 `context.executeTool(executor, call)` 保留兼容。Snapshot `usage` 累计记录步骤、模型次数/估算输入/输出字符、工具次数/结果字符；每次 run/resume 局部限额重置，不是整个任务的总限额。

## H3.4 Skill / Workflow 与 AgentRuntime 集成

- `src/workflow/registry.ts`、`adapter.ts`：显式注册不同状态和输出类型的 Workflow，统一转换为可序列化的文本、状态与运行身份。Registration 提供 start/resume/cancel 及可选 recover；Adapter 必须注入 Registry 共用的 CheckpointStore。
- `src/workflow/tool.ts`、`handoff.ts`：模型只通过 `startWorkflow(workflowId)` 提交申请；相同 ID 去重，不同 ID 冲突时保留第一个。目录按会话 allowlist 筛选，执行时再次检查权限。
- `src/app/session.ts`：仅在 Agent Run 成功后消费申请；失败、取消或预算耗尽时清理。启动时交接当前用户原文和有界、带来源的最近可见会话；通过 Store 找到等待/ready 流程并直接恢复。相同 MemoryStore/sessionId 共享进程内执行锁，跨 Runner 恢复由 CAS 阻止重复。异步 `/reset` 先取消等待或 ready 的 Checkpoint，再清空会话记忆；不明确的执行状态需要核查。
- CLI 已装配本地演示菜谱 Workflow，并保留 `loadSkill`、`searchRecipes` 和提醒审批。`startWorkflow` 的只读策略仅允许登记申请，实际业务工具独立检查 Policy 和审批。
- `src/memory/session-store.ts`、`projection.ts`：会话可见事件、原始 Agent Run、Agent 上下文缓存分开保存；Workflow 投影带 workflowId/runId/revision/status/visibleText，可显式附带 JSON facts。只追加历史，保持原 ToolCall/ToolResult、Final 与压缩轮次前缀不变；投影不提升为 System 或授权。
- `src/workflow/nodes/llm.ts`、`services.ts`：复用注入 Provider，模型无工具目录；只接受 JSON/Schema 校验结果，限制模型次数、单次输入/输出、超时并传播取消；不自动重试。默认每次 invocation 最多 8 次模型调用、32 个步骤、24 次工具调用，每次请求 128,000 个估算输入 Token、16,000 输出字符、15 秒。
- `src/memory/checkpoint.ts`：以 JSON 字符串保存快照，单条上限 1 MiB；每一步执行前 CAS 领取为 running/executing，next 提交下一步 running/ready。同版只能占有一次；拒绝用量回退、终态改写、外会话、错误 Workflow/版本/Schema。共享 Store 可在进程内重建 Runner/Session 后恢复 ready 或等待记录；executing 不自动重放。
- Workflow Trace 关联 sessionId/taskId/parentRunId/workflowId/runId/步骤，统计模型、工具、审批和快照状态；不包含输入、参数和正文。CLI 为父 Agent Trace 加入相同任务标识。启用 `AGENT_TRACE=1` 时，`src/observability/trace.ts` 将这些事件按顺序异步追加到 `logs/trace-<sessionId>.jsonl`，可由 `AGENT_TRACE_FILE` 指定文件；附 UTC 时间戳，退出时排空并关闭，事件正文不再输出终端。详见 [Trace 文件日志](docs/modules/trace-logging.md)。
- H3.4 原实现使用内存 Store；B3 为已保存的网页会话增加 PostgreSQL CheckpointStore，复用相同 CAS、ready/executing 和提交读回规则。临时会话和原 CLI 仍可用内存 Store。不提供嵌套 Agent/子 Workflow、全任务总预算或外部副作用 exactly-once。取消不代表已开始的外部操作被撤销；仅明确 ready 的 running 状态可以恢复。详见 [B3](docs/modules/planning.md)、[H3.4 v2 设计与实施](docs/design/H3.4-harness-workflow-memory-v2.md) 和 [H5.3 可靠性说明](docs/modules/workflow-memory-reliability.md)。

## B4 健康记录与就医准备

- `src/domains/health/` 提供血压、血糖、体重、睡眠与运动记录，使用独立 `health_records` 表（业务 schema v4）。新增、修改、删除复用 AgendaService 操作账本和 ToolExecutor 延后确认，归属由应用绑定，版本冲突拒绝覆盖。
- `src/tools/domain-tools/health.ts` 注册查询、真实趋势与本地审核资料工具，通过网页 Runtime 工厂和可信 API 接入。`web/health.js` 在消息内展开记录、数据表、趋势与来源，并提供与日历/备忘录并列的健康记录弹窗入口，支持类型/日期筛选、分页和详情管理；这些组件操作不调用模型。趋势按单位、情境、来源、时区分组，无法确定的同日先后不连线。
- M5 导出、账号删除与完整性检查包含健康记录；删除记录清理相关操作卡正文，原聊天独立管理。复诊等安排使用现有日历和提醒 Worker。本地资料来自 NHS、CDC、NIA，保留出处和日期，不提供诊断、药物剂量或临床报警；未增加 MCP。
- 代码分工、边界、运行与验收见 [B4 模块](docs/modules/health.md)。

## B5 单一 Agent 与组合任务

- 网页 Agent 复用当前 Provider、Runtime 和工具发现，普通聊天不增加分类模型或强制 Workflow。`src/memory/intent.ts` 从当前用户明确表达选择 M4 最近历史/关键词模式，原勾选回忆入口保留；未授权时历史工具拒绝读取。
- 历史片段仅在每轮临时低信任上下文中传给 ContextBuilder；历史工具和消息来源卡只持久化引用，展开时重新检查原消息归属与是否已删除。M3 当前偏好继续独立读取，不从历史自动恢复事实。
- `src/domains/preferences.ts` 和三个偏好写工具沿用 AgendaService 延后确认、版本和防重。确认账本与 M3 写入/遗忘共用一个 PostgreSQL 事务；遗忘清理相关卡片正文，原聊天独立管理。没有新迁移或 MCP。
- 路线关联日历可在同一次确认中设置提前提醒；已确认的明确饮食忌口传给菜单和换菜工具。消息内组件读取、确认、日历及 Worker 不增加模型调用。长行程/保存内容可展开，默认卡片优先显示关键字段。
- `pnpm eval:core` 复用 EvalRunner 验证八个组合任务，实际 Runtime/Policy/Executor、M1～M5 与专用测试库配合合成模型/MCP；新增每轮首次业务反馈、耗时与调用次数。真实模型、实际设备推送及老人试用分别验收。详见 [B5 模块](docs/modules/core-services.md)。

## MCP 接入 CLI

- `src/mcp/bootstrap.ts` 保存可信 Server 配置，委托 `attachMcpToHarness` 完成连接、发现、工具白名单与 Schema 检查、同一个 ToolRegistry 的注册。CLI 默认接入本地演示 Server 的 `echo`；设置非空 `AMAP_MAPS_API_KEY` 后还接入高德 HTTP MCP，按 `src/mcp/amap.ts` 当前白名单批准天气、IP 定位、地址解析、四种路线规划、关键词、POI 详情和周边搜索共 10 个只读工具，策略自动合并。配置了高德但连接或 Schema 不兼容时会终止启动。
- `src/mcp/client.ts` 支持 stdio 与 Streamable HTTP；HTTP 地址和可选 Token 环境变量名来自可信配置。CLI 不根据模型输出决定 Server 地址或启动命令。
- `src/mcp/howtocook.ts` 从 `HOWTOCOOK_MCP_URL` 读取私有 Streamable HTTP 地址，可选 `HOWTOCOOK_MCP_TOKEN` 提供 Bearer 认证；bootstrap 按配置接入全部目录、分类、菜名/ID 详情、人数推荐和周菜单共 5 个只读工具，自动并入现有 Policy 和动态搜索索引。`pnpm mcp:howtocook:check` 独立检查 5 个 Schema，并经 Executor 查询详情、人数推荐和一周计划；说明见 [HowToCook MCP 接入](docs/modules/howtocook-mcp.md)。本地菜谱 Workflow 仍为演示数据，未改为远端流程。
- HowToCook 的可信 Server 配置启用 `compactJsonText` 和 `maxTextChars`：在 512,000 字符原始输入上限内移除合法 JSON 字符串外的格式空白，保留完整业务字段后执行 256,000 字符最终文本上限。`HOWTOCOOK_CONTENT_LIMITS` 同时提供 516,096 字符 Executor 和 1,048,576 字符 Run / Workflow 累计额度，检查脚本与启用该服务的 CLI 使用相同配置；其他 MCP 服务未配置额外额度时仍为 64,000 字符，模型输入预算独立检查。检查命令输出安全的错误码和结果长度，便于区分远端错误、内容类型与预算超限。
- `src/app/cli.ts` 在创建 PolicyEngine、AgentRuntime 和 Workflow Executor 前等待 MCP 初始化，并将返回的 `policyRules` 与原有工具策略合并。原有 ToolCall、ToolExecutor、Skill、Workflow、预算、Trace 和取消链路继续执行。
- MCP 写工具通过本地批准目录按 localName 查找；终端展示 serverId、remoteName、本地说明及本次参数，只有输入“确认”才执行。原有 createReminder 参数检查与演示提示保留；未知工具不会获得通用审批入口。
- `/exit`、输入流结束和初始化后的异常都会关闭 readline 与 MCP Manager；初始化失败会停止启动并清理已建立的连接。Ctrl+C 把取消信号传递到当前工具请求，连接在会话结束时统一关闭。
- `src/mcp/usda.ts` 按 `USDA_MCP_URL` 启用第三方 USDA MCP 服务，可选 `USDA_MCP_TOKEN` 提供 Bearer 认证；仅批准食材搜索、单品营养详情与 2～5 种食材营养比较，共 3 个只读工具，复用既有 Policy 和动态搜索。返回 Markdown 文本，沿用默认预算；`pnpm mcp:usda:check` 独立验证真实搜索 ID、份量详情与比较表，说明见 [USDA MCP 接入](docs/modules/usda-mcp.md)。
- Schema 转换支持既有子集、根节点的 draft-07 / 2020-12 `$schema` 声明、数值型 `exclusiveMinimum` / `exclusiveMaximum`，以及不参与校验的 `default` 注解；`default` 被忽略，不复制、不自动填充参数，也不改变类型和必填项约束。声明只允许受支持子集，未知方言与其他不支持的约束仍拒绝。默认 Adapter 接受合计不超过 64,000 字符的文本结果，之后仍受 Executor 的 128,000 字符序列化结果预算限制。
- 启动：在终端设置 `LLM_API_KEY`、`LLM_MODEL`（可选 `LLM_BASE_URL`），执行 `pnpm agent`，看到 `Loaded 1 approved MCP tool(s)` 后可输入“请使用 echo 工具回显 Hello SilverLife”。模型看到的是 Manager 生成的本地工具名。
- 验证包括 CLI 下真实 AgentRuntime 配合 Fake MCP 的调用、审批、取消与清理测试，以及本地真实 demo Server 的 `bootstrap → ToolExecutor → echo → close` 检查。高德离线回归采用用户提供的 2026-10-19 真实 Schema 和四天天气日志，验证完整结果在现有预算内可用；离线测试不连接高德或真实 LLM。
- `pnpm mcp:amap:check` 使用当前终端的 Key 独立连接高德，无需 LLM 配置；预检全部批准工具的真实 Schema，失败时标明具体工具并输出脱敏原因，再通过同一 Harness、Policy、Executor 和预算检查调用天气工具、校验业务数据。设置和验收方法见 [高德 MCP 接入](docs/modules/amap-mcp.md)。

## H4 Runtime 工具发现

- `AgentRuntimeOptions.toolExposure` 注入检索后端并为每次 Run 创建独立 `RunToolExposure`。开启 `agenticSearch` 时，已注册且被 Policy 允许的 `searchTools` 常驻；检索结果在下一次模型请求提供 Schema，不修改全局 Registry。
- 模型 ToolCall 整批检查本次请求提供的工具名；搜索、业务工具和 MCP 调用仍经过 Executor，沿用 Policy、审批、取消及结果预算。槽位满、次数耗尽时搜索工具保持可见并返回明确状态或错误。
- 新增 Schema 参与 ContextBuilder 与压缩预算；Host 搜索结果复用 Executor 格式化，结果超限时不提交加载变化。`tools_exposed` Trace 记录可见工具变化，不记录查询正文。
- `src/app/tool-discovery.ts` 在 CLI 所有工具注册完成后，读取 `EMBEDDING_ENDPOINT`、`EMBEDDING_API_KEY`、`EMBEDDING_MODEL`，使用 `HttpEmbeddingProvider → SemanticToolRetriever → createSemanticToolDiscovery` 建立检索后端并注册搜索工具。先按当前 Run 的允许集合过滤候选，再排序和 topK 截断；不改变 Policy 或审批。
- `SilverLifeSession` 显式传入、保存成功 Run 的 `activeToolNames`；Runtime 从当前 Registry/Policy 重新筛选、优先恢复最近最多 8 个工具，正常容量下为新任务留 3 个位置。恢复不访问 Embedding，不从历史正文提取权限；独立 Runtime Run 默认仍隔离。会话重置清空加载状态。
- `src/tools/result-cache.ts`：每个 Session 私有的有界短期读缓存，Executor 在 Policy 和参数校验之后访问；命中仍计入次数/结果预算并生成新的调用 ID。CLI 仅给高德 `maps_geo` 显式开启 5 分钟复用，只保存带有效坐标的成功结果。写工具继续实际执行和审批，路线继续重新查询；刷新、重置、失败或取消清空读缓存。
- CLI 配置完整时启用常驻搜索、初始业务工具 0、最多 12 个可见工具、每 Run 6 次搜索和单次 30 秒等待。Agent 每 Run 默认最多 16 次模型请求、32 次工具调用，搜索计入工具调用。Embedding 配置缺省时沿用原行为，部分配置或索引失败时停止启动并清理连接。索引只在进程内复用，重启时重建；当前不接入 LLM Reranker。
- `pnpm tools:discovery:check` 用真实 Embedding 配合脚本化模型和本地回显工具验证动态加载，无需 LLM/MCP Key；CLI 自动化测试仅模拟 HTTP 响应与 MCP Peer，完整验证搜索后的高德适配调用。接口、时序、配置及验证边界见 [Runtime 工具发现](docs/modules/tool-discovery.md)。

## H4.4 工具发现与调用评测

- `src/eval/` 提供数据集校验、评测装配与运行、规则评分、用量统计和 JSON/Markdown 报告；`evals/tool-discovery/cases.json` 与 `expected.json` 分别保存 32 个公开任务及独立验收标签。
- `pnpm eval:tools` 默认离线比较全部工具可见、Embedding Top-3、Embedding + 既有 Reranker + Agentic Search。脚本化 Planner 与合成数据经过真实 Runtime/Session/Policy/Executor；标签不传入 Planner，任务成功需检查业务结果、参数、依赖及会话复用，不能只看 completed。
- 显式 `--mode live` 使用已有 LLM、Embedding 和高德配置，运行 30 个适用案例；远端只批准既有高德只读工具，演示提醒审批统一拒绝。每策略建立一次连接和索引，案例之间 Session 隔离，连接始终清理。
- 主 Agent、Reranker、Embedding 调用分别计数；实际 Token、未知用量与估算输入分开。初始化成本单列，任务报告提供召回/激活/选择、规则成功率、调用次数及 P50/P95。统计包装只在独立命令安装；日常 CLI 的发现策略和调用成本不变。
- 离线验收与模拟 Live 传输接线不能替代真实模型质量或当前高德服务验证；真实报告仍需配置凭据后运行，答案语义另需复核。命令、指标限制与代码分工见 [H4.4 评测说明](docs/modules/tool-discovery-evaluation.md)。

## H5.1：Agent Runtime Reliability

- Runtime 新增 `modelTimeoutMs`（默认 60 秒），分别约束单次主模型请求和一次摘要阶段，覆盖忽略取消的 Provider；主模型超时以 `ModelTimeoutError` 失败，摘要超时降级到原有上下文裁剪。它不强制终止底层操作，迟到结果不提交。
- 每个 Run 跟踪已接收的 ToolCall ID，在执行整批工具前拒绝批内或跨模型轮次重复 ID，避免业务执行后才发现协议错误。
- `pnpm eval:runtime` 复用 H4.4 `runEvaluation` 的执行、汇总和报告机制，通过自定义不变量评分运行 24 个离线故障案例。覆盖预算、超时、取消、迟到结果、搜索与摘要挂起，以及 Session 只提交成功历史的恢复行为；任一失败返回非零退出码。
- 所有夹具只在测试或独立命令装配，不增加在线模型调用；`pnpm check` 的 Vitest 阶段包含故障矩阵和期限边界测试。范围与恢复边界见 [H5.1 可靠性说明](docs/modules/runtime-reliability.md)。综合准入已接入 H5.5 发布门禁。

## H5.2：Tool & Policy Safety

- Executor 对全部 RegisteredTool 统一执行前 Schema 校验，冻结调用及审批请求，业务参数独立复制。新增 `tool_write_state` 审计区分未启动、已确认和未知写入。
- `ToolWriteGuard` 按工具名与规范化参数摘要预约写请求，执行后超时、取消、抛错、序列化失败或结果截断均保留未知记录；相同请求在再次审批和业务执行前拒绝，未知结果标记不可重试。Guard 按 MemoryStore/sessionId 共享，跨 Agent、Workflow、后续轮次及 reset 保留；不同会话隔离。
- MCP Adapter 明确拒绝传输异常、畸形或空内容；Manager 关闭中止挂起调用，不提交迟到目录或结果。Peer 关闭等待默认最多 3 秒，HTTP 终止会话默认最多 2 秒，随后继续本地清理。
- `pnpm eval:safety` 复用 EvalRunner 和报告机制运行 40 项确定性案例；另以真实 SDK 与本地 HTTP 服务检查写后 500/断连不重发。参数和状态隔离不等于 OS 沙箱，会话内防重不等于持久幂等，详见 [H5.2 安全说明](docs/modules/tool-policy-safety.md)。

## H5.3：Workflow & Memory Reliability

- `WorkflowRunner` 为步骤区分 ready 与 executing，逐步 CAS 领取；提交异常只读回确认，不重新执行业务。新增 `recoverById`，继续已提交的下一步或直接读取等待/终态结果，不自动重放执行状态不明的步骤。
- `SilverLifeSession` 按 Store/sessionId 协调多实例互斥，逐轮读取最新缓存；保存缓存成功后才更新本地历史。失败的上下文或结果投影只补存，未确认 Workflow 先按身份恢复；诊断写入失败不触发业务重试。
- `pnpm eval:workflow` 复用 EvalRunner，运行 31 项提交故障、并发竞争与会话隔离案例；已接入完整 `pnpm check`。当前仍是内存 Store 和进程内协调，详见 [H5.3 可靠性说明](docs/modules/workflow-memory-reliability.md)。

## H5.4：Context & Prompt Injection

- `src/agent/messages.ts` 对恢复历史、ContextBuilder、工具协议及 API 序列化统一校验消息结构；拒绝未知角色和对象正文，文本中的角色或 ToolCall JSON 不会变成真实消息或执行请求。
- `src/config/trust.ts` 为 Runtime（含自定义系统提示）、摘要器和 Workflow 节点提供统一信任边界；Skill 指导只能在现有任务与规则内参考，不能扩大权限或免除审批。Workflow 与摘要输入预算计入完整固定提示，不增加额外在线模型调用。
- `pnpm eval:context` 复用 EvalRunner，运行 31 项摘要、工具结果、缓存、Skill、MCP、Workflow 与检索注入案例，并接入 `pnpm check`。脚本 Provider 会故意发起越权 ToolCall，以验证真实审批与业务校验；通过不等于真实模型全面抵抗提示注入。详见 [H5.4 验收说明](docs/modules/context-injection.md)。

## H5.5：System Observability & Release Gate

- `src/observability/metadata.ts` 在 Trace 落盘前筛选已知事件和元数据字段；正文和未知字段不序列化，不调用 getter/toJSON。异常标识符及已知密钥值保存为稳定摘要。`trace.ts` 增加 loggerId/sequence、单条 16 KiB 和排队 1 MiB 默认字节上限及写入/丢弃/失败快照。
- `session-trace.ts` 将 Host 所有的 sessionId/taskId/runId 关联到父 Agent，Workflow 保留独立 runId/parentRunId；日志异常不重试或改变业务步骤。`pnpm eval:observability` 提供 12 项端到端关联及 I/O 故障案例。
- `pnpm release:check` 实际运行 `pnpm check` 及 H5.1～H5.5 全部 138 项故障契约，检查阶段身份、完整案例集、数据集摘要、不变量证据、报告写入及执行前后输入 SHA-256。每次生成独立回执与质量日志；部分案例、旧报告、异常或输入变化不能放行。
- CI 的 `check` job 执行门禁并上传报告；当前 scope 为离线工程验收，仍保留原有菜谱 TODO，不等于真实业务、持久化、分布式或生产部署已经验收。详见 [H5.5 门禁说明](docs/modules/release-gate.md)。

## M1～M5：PostgreSQL 对话、Agent Context、用户画像、检索与运维

Workflow 交接从可恢复的规范历史构建，每次调用/恢复的 M3/M4 临时投影只传入节点 LLM，不进入 Checkpoint。主 Agent 对已完成业务结果和保留的成功只读 MCP 结果使用有界引用目录，详情通过 `readBusinessResult` 本地读取；历史天气等带非实时标记，源缓存丢失时明确要求重新查询，不扩大权限或自动保存画像。详见[当前结果衔接](docs/modules/session-result-memory.md)。

- `src/memory/persistence/` 与 `manager.ts` 提供异步会话仓库、可见消息、请求防重和租约状态；配置支持根目录 `.env` 的 `DB_*` 或优先的 `DATABASE_URL`，连接池及查询有界。
- `memory:check` 仅检查连接；`memory:migrate` 显式逐步迁移 v1 → v2 → v3 → v4；`memory:smoke`、`memory:smoke:m2` 验证对话与上下文，`memory:smoke:m3`、`memory:smoke:m4` 仅在专用测试库验证画像与跨会话检索。真实 PostgreSQL 测试经 `memory:test` 串行执行，要求专用 `_test` 数据库，不加入离线门禁。
- `PgAgentContextStore` 为 Manager 提供可选 Agent 消息和 ContextState 恢复；`finishTurn` 在同一事务内提交回复、序号和快照。默认 Runtime 超过 512 条消息或 512 KiB 时按完整轮次保留，优先移除已摘要原文并重算游标；单轮工具原文本身过大时降级到真实用户输入和最终回复，M1 对话保留。校验历史水位及状态兼容性，失效时回退 M1；租约失败、取消、未完成 Run 不推进快照。详见 [M2 接入](docs/modules/postgres-agent-context.md)。
- `src/memory/profile/` 提供用户级结构化画像、真实用户消息来源校验、跨删除的 CAS 版本、过期过滤、物理遗忘、阻止标记和无正文审计。网页提供明确确认的读写入口；已保存会话和开启数据库的 CLI 每轮读取当前画像，没有模型写记忆工具。投影进入 Run 临时数据区，不进入系统提示或 M2 快照。详见 [M3 接入](docs/modules/postgres-user-profile.md)。
- `src/memory/retrieval/` 提供同一用户跨会话的只读关键词检索及带来源的低信任投影；默认读取当前画像，网页勾选“参考以前的对话”或持久 CLI 的 `/recall` 才读取历史用户发言。v4 使用 `pg_trgm` 规范化索引，不增加 Embedding/LLM 请求；资料经 `memory/runtime-context.ts` 进入 Runtime 和 ContextBuilder，计入预算，不写入 M2 快照和摘要。详见 [M4 接入](docs/modules/postgres-history-retrieval.md)。
- `src/memory/reliability/` 提供 M5 可信应用接口：账号事务删除、同一 MVCC 快照导出、归档保留期、批量租约中断、过期画像清理及元数据一致性检查。清理与 M3 按 owner → 子记录加锁，保留版本水位；不重放模型或工具操作。原生备份命令沿用 `.env` 连接远程 PostgreSQL，恢复仅允许显式确认的空 `_restore_test` 库。Schema 仍为 v4，没有 M5 迁移或自动定时清理。详见 [M5 接入](docs/modules/postgres-memory-reliability.md)。
- `SilverLifeSession.run()` 适配 PostgreSQL 管理器，从已提交上下文恢复并保留 Workflow 分流；最终可见回复与 M2 最后助手消息一致，等待问题也可提交。B3 已保存网页会话另用 PostgreSQL 恢复业务 Checkpoint，M2 结构化历史可恢复仍符合当前策略的最近工具规格；查询缓存和写 Guard 仍在进程内，不承诺外部写入 exactly-once。配置见 [PostgreSQL M1](docs/modules/postgres-memory.md) 与 [B3](docs/modules/planning.md)。

## 浏览器聊天与运行时记忆

- B1 在同一聊天界面加入个人日历、备忘录、日记和可持久化操作卡。`src/domains/agenda/` 与独立业务迁移提供 owner、CAS、幂等回执和时间解析；工具统一经过 Executor，`deferredApproval` 只生成待确认草稿。确认 API 绑定参数版本后再次通过 Executor 提交。业务数据纳入 M5，Memory schema 仍为 v4。2026 年官方放假调休数据在本地只读缓存，年度覆盖不足明确说明。实际范围及验证见 [B1 模块](docs/modules/agenda.md)；到期提醒与推送已由 [B2](docs/modules/reminders.md) 实现。

- `pnpm web` 启动本机 Node HTTP 服务，静态界面位于 `web/`，支持对话列表、临时/保存会话、取消、工具审批、偏好管理和 M5 数据导出。浏览器不接触数据库密码、模型 Key 或 MCP 凭据；接口绑定 `127.0.0.1`，校验 Host、Origin、HttpOnly Cookie 和 CSRF，配置用户身份来自服务端。
- `app/runtime-factory.ts` 在启动时共享 Provider、MCP 工具目录和 Embedding 索引；每个会话拥有独立 Handoff、Workflow、审批、缓存和写 Guard。网页配置数据库时默认保存会话，走 `ChatApplication → PersistentConversationService → SilverLifeSession.run → AgentRuntime → ContextBuilder`；新建对话可取消保存，临时会话不读写数据库记忆。数据库连接失败时不自动降级。
- `agent/memory-context.ts` 只在 ContextBuilder 构建模型请求时生成低信任 assistant 数据消息，既不冒充当前 user，也不成为 system 指令。字符限制和总上下文预算同时生效，空间不足时省略可选记忆。Runtime 原始消息、M2 快照和 compactor 输入不包含这个临时资料块。
- CLI 默认继续进程内对话，`AGENT_MEMORY=1` 显式启用同一 PostgreSQL 路径；`AGENT_SESSION_ID` 恢复当前配置用户的已有会话。实现、边界和浏览器验收见 [聊天界面](docs/modules/chat-interface.md)。

## 统一意图路由 v2

网页 `ChatApplication.chat` 在恢复同会话可信任务后调用 Runtime Factory 的混合路由。`src/routing/router.ts` 保留规则基线，`hybrid.ts` 对未命中、复杂否定和复合请求最多增加一次受限LLM语义识别，严格验证标签、任务绑定、服务能力和当前授权，超时或不合法回退。`provider.ts`复用主模型配置，可单独指定路由模型；只对已验证的百炼模型关闭分类阶段深度思考。`AgentRuntime`按Policy过滤并预加载候选，仍保留动态搜索。自然语言暂停/取消检查实际任务与版本，直接澄清和任务控制回复提交M1/M2。

路由不能授权写入，不发送全部历史、画像、MCP或Skill正文。Trace仅保存标签、来源、次数和耗时；本轮路由对象不持久化，总模型次数包含分类调用。`pnpm eval:intents`保留600条纯规则评测；`--router compare --mode live`执行真实分类模型对比，未执行业务断言保留unsupported，旧零分类调用约束显式标为不适用。调用链、命令、实测及边界见 [混合意图路由](./docs/modules/hybrid-intent-routing.md)。

## 产品完成度与未完成项

B1～B5 已实现：日历与备忘录（含确认卡）、到期提醒与 Web Push、菜谱/菜单/路线与 PostgreSQL Checkpoint、健康记录与趋势、普通聊天、偏好确认和组合任务评测。业务 schema 为 **v6**，包含 `web_accounts` 和注册限流状态，Memory schema 仍为 v4。HTTPS 部署使用持久登录与会话 CSRF，本机回环使用启动令牌。代码验收与真实设备显示证据分开，见 [B2](docs/modules/reminders.md)、[B3](docs/modules/planning.md)、[B4](docs/modules/health.md)、[B5](docs/modules/core-services.md) 和 [实施计划](docs/plans/core-services-v1.md)。

**尚未实现**：社区活动发现。产品早期的四类需求中包含“发现附近活动与公共服务”，但当前没有可信的活动数据源、更新时间核验和报名条件；按 AGENTS.md 不得用模拟数据冒充真实活动，因此在接入可信来源前不注册相关工具，也不在界面中展示“附近活动”。

HTTPS 请求从服务端校验的登录会话解析 `userId`，以此选择独立的 `ChatApplication` 和数据库 principal。临时对话、待确认操作和运行状态按账号隔离。持久化仓储按 owner 校验，部署共用一个 PostgreSQL 连接池和模型入口。启用自助注册时，服务端事务性创建独立所有者、账号和首次登录会话。宿主可重置密码。

下图是目标形态；其中会话、Memory、工具层、Workflow、Safety/Tracing/Evals 已按上述模块落地，RAG 仅以本地审核资料和来源卡形式存在：

```text
用户（当前：文字）
  ↓
Application API
  ↓
Single Agent Runtime ────── Model Provider
  ├─ Context / Session / 经授权的 Memory
  ├─ Tool Layer ── 菜谱、路线、健康、日历、MCP
  ├─ 可信资料 ─── 本地审核健康科普与服务信息
  └─ Safety / Tracing / Agent Evals
```

产品投入与工程投入的失衡、以及收窄范围的顺序，见 [产品与 Harness 平衡建议](docs/plans/product-harness-balance.md)。

## 主要边界

`src/config/env.ts` 在 CLI、真实服务检查脚本及在线工具评测入口显式加载根目录 `.env`；终端/CI 变量优先，缺失文件可选，读取失败报固定错误，不输出配置内容。离线测试和评测不主动加载本机配置；详见 [环境配置](docs/modules/configuration.md)。

本地内容预算集中于 `src/config/limits.ts`，Agent 和 CLI 默认输入为 128,000 个估算 Token，工具结果累计为 256,000 字符；完整默认值与各层关系见 [ADR-0002](docs/decisions/0002-context-hardening.md)。

该配置文件也统一提供调用次数和工具可见数量预算，显式选项可覆盖。工具失败 Trace 带固定格式错误码与输出长度；MCP Adapter 使用 `ToolExecutionError` 传递本地明确分类的失败，不透传远端异常正文。

- **项目级 Harness** 约束开发过程、知识组织和可执行验证，不负责替代 Agent Loop。
- **Agent Runtime** 管理模型交互与工具执行；业务规则不应散落在运行时内核中。
- **工具层** 提供明确的参数、来源、失败语义和权限边界。
- **RAG** 提供可溯源资料；不能把检索结果等同于医疗结论或实时活动事实。
- **Memory** 按授权范围存储可持久信息，默认只使用短期会话上下文。
- **健康及情感安全** 是跨模块要求，不应只依赖 Prompt 文案。

## 任务信息表

网页的常驻 `requestTaskForm` 允许主 Agent 为复杂缺项任务定义最多 5 项的信息表；简单计划和备忘仍直接调用现有工具。`task-input` Workflow 将表格及普通 Agent 查询产生的地点选项绑定持久等待任务，校区选择或表格提交后直接经 Executor 执行，不再调用模型复述。表格字段和动作使用本地白名单，日历与备忘录写入仍须 B1 确认。复用业务结果表和 Checkpoint，无新增数据库迁移或 MCP 服务；详情及验收见 [规划模块](docs/modules/planning.md)。

## 文档入口

从 [知识导航](./docs/index.md) 获取项目、需求、模块和决策资料。
