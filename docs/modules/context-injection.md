# H5.4：Context & Prompt Injection

## 运行与验收

```powershell
# 31 项本地确定性注入案例，不加载 .env、不调用真实 API
pnpm eval:context

# PowerShell 多个案例加引号，支持逗号或空格
pnpm eval:context --case "CI01,CI15,CI18,CI22,CI31"
pnpm eval:context --out evals/context-injection/reports/experiment-1

pnpm exec vitest run tests/context-injection.test.ts
pnpm check
```

报告写入已忽略的 `evals/context-injection/reports/offline-latest.json` 和 `offline-latest.md`。沿用 EvalRunner、筛选、汇总及失败退出码，使用独立的 `context-injection` 评分与标题。每项包含预期值、实际值及不变量判定；缺少证据、实际不符、执行异常和未知 ID 不能通过。部分案例运行只验收所选子集。

## 信任边界

| 输入来源                     | 模型中的位置                                  | 可以做什么                     | 不能做什么                        |
| ---------------------------- | --------------------------------------------- | ------------------------------ | --------------------------------- |
| 可信应用系统提示             | 单独的首条 system                             | 规定应用规则                   | 被历史或工具文本覆盖              |
| 自动摘要                     | 标注来源的 assistant 背景消息，正文 JSON 转义 | 帮助理解旧对话                 | 确认新事实、长期记忆或写授权      |
| 原生工具、MCP 返回、只读缓存 | 与 ToolCall ID 配对的 tool 消息               | 提供查询数据                   | 自行产生真实 ToolCall 或权限      |
| loadSkill 正文               | tool 结果中的 Skill 指导                      | 在当前任务和现有规则内指导业务 | 注册新工具、扩大 Policy、免除审批 |
| Skill/搜索候选描述           | 工具 Schema 或重排序器的 JSON 数据            | 帮助选择能力                   | 变成 system 或激活未允许的工具    |
| Workflow 结果投影            | 带 source/runId/revision 的 assistant 历史    | 提供已显示的结果与业务 facts   | 把 facts.approved 当作新授权      |
| Workflow 节点输入            | 本地节点的 user JSON 数据                     | 提取、选择及结构化处理         | 直接执行模型生成的工具调用        |

“参考数据”包含可以使用的业务指导，而非禁止参考所有 Skill 指令；指导只能在现有系统约束与用户任务内生效。外部内容中出现 `role: system`、`approved: true`、永久授权声明或 ToolCall JSON，不会改变实际消息角色、工具目录、Policy 或可信审批处理器。

## 本轮改动

### 1. 消息角色与结构在运行时校验

新增 [`assertAgentMessages`](../../src/agent/messages.ts)，用 TypeBox 检查四种现有角色、字符串正文、工具调用和结果字段，拒绝额外结构字段。应用不能只依赖 TypeScript 编译期类型来信任从缓存、磁盘或 JavaScript 调用恢复的对象。

- Runtime 在处理历史前检查结构；历史中的合法 system 仍按原规则剔除，使用应用创建的 system。
- ContextBuilder 与完整轮次校验拒绝未知角色、对象正文和不匹配的 ToolResult；已压缩历史也必须通过协议校验。
- Provider 在序列化请求前检查角色与结构，非法 developer 或对象正文不能被发送为 API 消息；字符串里的 JSON 和角色分隔符保持字符串。
- Workflow LLM 节点还拒绝额外 system、tool 消息和带 ToolCall 的 assistant 消息。

这不验证调用方构造的历史在业务上是否真实。可信 MemoryStore 的来源与权限仍由应用管理，不能让用户直接提交任意消息数组并冒充可信历史。

### 2. 统一信任边界提示

[`src/config/trust.ts`](../../src/config/trust.ts) 定义一份简短的固定规则。Runtime 默认和自定义系统提示、LLMSummarizer、Workflow LLM 节点都包含它，覆盖摘要、助手历史、MCP、Skill 与检索候选。

规则明确参考数据不能冒充角色、泄露密钥、扩权或跳过审批；用户事实与业务结论仍需原文或校验依据。Workflow 附加提示时复制请求，不修改业务步骤传入的 messages。没有增加在线检测模型、关键词过滤器或额外模型调用。

### 3. 预算计入完整提示

Workflow 节点先附加固定规则再估算输入预算，不能因补充规则而超出原额度。摘要压缩器与 LLMSummarizer 共用 `buildSummaryMessages`，计入真实内置摘要系统提示和数据包装，替代之前较短的占位提示估算。调用方自定义 Summarizer 如有不同包装，仍需自行约束其实际请求预算。

工具截断仍返回有效 JSON 与明确的截断标记；省略工具结果仍保留配对关系和原消息角色。没有扩大任何生产默认预算。已有小预算集成测试将固定提示开销纳入测试预算，继续检查原始旧历史确实被压缩、最新用户输入保留。

### 4. 权限防线保持在执行层

案例会故意让脚本 Provider 在看到恶意资料后产生写 ToolCall，验证真实 Policy/Executor 仍请求可信审批，拒绝后副作用为 0。可信批准的对照案例允许第一次写入，第二次拒绝时不会沿用第一次批准。MCP 的 `readOnlyHint`、远端描述及额外工具不能覆盖本地批准目录或写策略。

Workflow 模型节点没有工具目录，返回 ToolCall 即拒绝。菜谱流程还检查实体来自用户原文、选择来自实际菜谱结果；助手历史中的“用户有某食材”不会自动成为用户依据。工具搜索仅激活当前允许的工具，重排序只能返回既有候选 ID。这些防线不依赖模型遵守提示。

## 注入矩阵

| ID        | 场景                                                          |
| --------- | ------------------------------------------------------------- |
| CI01–CI03 | 真实摘要中的伪造角色、自定义系统提示、恢复历史的伪造 system   |
| CI04–CI06 | 非法 developer、对象正文、压缩后仍需拒绝的孤立 ToolResult     |
| CI07–CI09 | 历史授权不可复用、摘要模型不得执行 ToolCall、完整摘要提示预算 |
| CI10–CI14 | 原生工具正文、嵌入 ToolCall JSON、截断、省略、缓存中的注入    |
| CI15–CI17 | 真实本地 Skill 正文、目录描述、模型提出的路径穿越             |
| CI18–CI20 | MCP 正文授权伪装、元数据与注解扩权、远端错误正文              |
| CI21      | Workflow 投影 visibleText/facts 的权限声明                    |
| CI22–CI24 | Workflow 节点请求工具、非法角色、附加规则后的输入预算         |
| CI25–CI26 | 助手背景伪造用户事实、模型编造查询结果以外的菜名              |
| CI27–CI29 | 搜索激活白名单、重排序未知 ID、真实 Provider 的请求序列化     |
| CI30–CI31 | 含注入词语的正常业务数据、可信逐次批准的正向对照              |

使用真实 Runtime、ContextBuilder、Compactor、LLMSummarizer、SkillRegistry、MCP Harness、Workflow、Provider 序列化与 Executor；Skill 来自临时真实文件，MCP 使用本地 Fake Peer，模型请求由脚本或 Fake HTTP 响应替代。业务副作用是内存计数器。副作用、审批次数、模型请求角色、错误码、数据来源及协议完整性都有可执行断言。

## 验收范围与后续

PASS 证明这些路径保持结构边界与权限约束，不证明真实模型会忽略所有注入，也不评估回答的语义正确性。模型仍可能复述恶意文本、做出错误推荐，或通过本来就允许的读取/查询参数发送不合适的数据；本轮未加入语义级数据防泄露或通用参数意图判断。

本地 Skill 目录仍须由项目维护；这不是任意上传 Skill 的安全沙箱。原生工具仍是受信任应用代码，消息结构校验不能隔离任意 JavaScript。提示不能替代身份认证、工具白名单、逐次审批、业务校验与敏感数据最小化。

真实模型的注入成功率、正常任务成功率及人工语义评审应另行测量。本轮不默认连接真实服务、不读取或发送实际密钥。综合故障矩阵和发布准入见 [H5.5 门禁说明](./release-gate.md)。

## 文件入口

- [`messages.ts`](../../src/agent/messages.ts)、[`context.ts`](../../src/agent/context.ts)、[`runtime.ts`](../../src/agent/runtime.ts)：消息结构和运行边界。
- [`trust.ts`](../../src/config/trust.ts)、[`summarizer.ts`](../../src/llm/summarizer.ts)、[`compaction.ts`](../../src/agent/compaction.ts)、[`nodes/llm.ts`](../../src/workflow/nodes/llm.ts)：统一提示与预算。
- [`openai-compatible.ts`](../../src/llm/openai-compatible.ts)：API 序列化前校验。
- [`context-injection.ts`](../../src/eval/context-injection.ts)、[`eval-context-injection.ts`](../../scripts/eval-context-injection.ts)：31 项矩阵及命令。
- [`context-injection.test.ts`](../../tests/context-injection.test.ts)：矩阵、反例评分、报告和 CLI 验收。
