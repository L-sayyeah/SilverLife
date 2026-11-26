# 聊天界面与 Runtime 记忆接入

## 启动

在项目根目录运行：

```powershell
pnpm web
```

浏览器打开终端打印的完整启动链接。Node 后端读取已有根目录 `.env`，使用其中的模型、MCP、Embedding 和数据库配置。数据库可以位于远程服务器。

`WEB_PORT` 可修改端口；`WEB_USER_ID` 默认 `local_user`，是服务端固定的本机用户。保持该 ID 稳定，网页与 CLI 才能共享同一用户的会话和偏好。没有数据库配置时，仍可临时聊天；数据库暂时不可用时会提示，临时聊天不依赖数据库连接。

HTTPS 模式使用账号登录。每个账号有独立的会话列表、临时对话、运行状态和数据库所有者，登录后顶部显示账号首字母。多个设备登录同一账号时共享该账号的数据。同一浏览器配置文件的标签页共享登录 Cookie。启用 `WEB_ALLOW_SIGNUP=1` 后，登录框显示「注册账号」。注册部署和密码重置见 [HTTPS 部署](./reminders.md#3-https-账号部署)。

```powershell
# 只体验界面，关闭真实模型、MCP 与 Embedding 请求
$env:WEB_DEMO_MODE = '1'
pnpm web
```

演示模式有明确横幅，模拟回复不代表真实查询。退出演示时删除终端变量或设为 `0`，然后重新启动。即使在演示模式，主动保存会话仍会使用已配置数据库；需要隔离时使用专用测试配置。

`pnpm build` 后也可执行 `pnpm start:web`，需保留项目根目录的 `web/`、`skills/`、`data/holidays/` 和配置文件。

### 部分 MCP 服务不可用

网页启动允许隔离暂不可用的 MCP 服务：连接、工具发现或 Schema 校验失败的服务不注册工具和 Policy 规则，其余已验证的服务继续使用。页面持续显示“食谱查询暂不可用”等提示，终端输出具体服务ID、失败阶段及脱敏原因（超时、连接拒绝、域名解析、工具校验等）。普通聊天与图片分析仍使用已配置的模型。HowToCook 故障时不注册本地演示菜谱作为替代，Agent 和路由只看到当前可用的真实工具。

该模式由网页入口显式开启。CLI、评测和未传 `allowPartial` 的底层 Harness 保持全部发现成功才启动；配置错误、Native 名称冲突和 Embedding 索引初始化失败仍会明确阻止启动。数据库连接独立处理，MCP 隔离不会把保存会话自动改成临时会话。

服务恢复后重启 `pnpm web` 可重新发现；启动期间的目录保持固定，不自动批准新工具或重试业务写操作。`pnpm web:startup:check` 不读取 `.env`、不连接数据库或真实服务，通过故障注入和真实浏览器验证单个 MCP 离线时仍可聊天、上传图片，并检查手机上的提示。`pnpm web:check` 继续用于依赖专用测试数据库的完整持久化回归。

B1 已加入同一聊天入口的计划、备忘录、日记、可编辑确认卡与日历组件，见 [B1 使用和调用链](./agenda.md)。B2 增加提醒设置、通知中心、独立 Worker 与浏览器推送，见 [B2 配置与验收](./reminders.md)。业务记录经确认后独立保存，默认时区可用 `WEB_TIME_ZONE` 配置。

## 如何使用

1. **临时聊天（默认）**：配置数据库后，首次打开且没有可恢复的当前会话时仍自动创建临时会话；“开启新的对话”默认不勾选“保存这段对话”。对话只在本次服务进程内保留，不读取 M3 画像、不写数据库；需要保留时由用户在新对话窗口显式勾选保存。
2. **保存会话**：新建对话时勾选“保存这段对话”，或在窗口中选择保存；消息、工具上下文和摘要状态通过 M1/M2 提交，刷新页面或重启服务后可继续；每轮完成即保存，无需退出时再保存。已保存的查询结果也属于保存范围。已有临时会话不会自动转存，重新打开时保留原模式。
3. **使用偏好**：可直接说“请记住：不吃香菜”“修改饮食偏好，改成：不吃芹菜”或“请忘记不吃芹菜这条偏好”，在本条回复的确认卡上核对、编辑或取消；“我的记忆”保留手动入口。已保存会话每轮读取当前有效画像；不会从聊天自动提取事实。
4. **主动回忆**：在保存会话直接问“我们上次聊了什么？”或“帮我查找以前关于菜谱的对话”，也可勾选“参考以前的对话”，只对这次发送生效，检索同一用户的其他会话。复用 M4 最近发言或关键词匹配，不新增模型或 Embedding 请求；关键词查询超过 256 字符取前 256 字符。来源卡可展开核对，原消息删除后显示不可用；默认不召回，见 [B5](./core-services.md)。
5. **取消和审批**：“停止”传递 AbortSignal；写工具必须在审批卡片中明确确认。拒绝、超时、取消和断开连接不会自动批准。停止回复不等于回滚已开始的外部操作。
6. **管理数据**：顶部可修改名称、删除会话；“我的记忆”提供 M5 JSON 导出。删除会话清理其消息、快照及消息来源画像，并撤销该会话下尚未确认的业务草稿（不能再用原版本确认）；忘记单条偏好不删除原聊天。此前模型回复如果自然引用了某条偏好，该文字仍属于聊天历史，需另行删除会话。

界面显示执行进度和最终回答。当前 Provider 不支持逐 Token 输出，SSE 传输的是状态、审批请求及最终答案，没有伪造逐字生成。

### 多段对话同时处理

网页按会话保存运行状态。A 正在回答时，可以切换或新建 B 并发送问题；同一会话仍一次只处理一轮。切换会话不取消原请求，输入草稿分别保留。侧栏显示“回答中”“待确认”或后台完成后的“有新消息”。

消息节点、审批卡、进度和取消标记绑定发起请求的会话。“停止”只取消当前可见会话；后台回复不会插入另一个会话，也不会抢走输入焦点或隐藏另一个会话的进度。保存会话的成功回复继续经 M1/M2 提交，返回原会话或刷新后可读取。快速切换时丢弃旧的加载结果，避免覆盖最后选中的会话。

进行中的请求仍依赖当前网页连接；切换对话可以继续处理，关闭网页或连接断开仍沿用原有取消机制。审批只在原会话展示，等待期间不会自动同意。后台完成的页面节点最多暂存12段，持久化记录继续由数据库管理。

### 图片对话

输入框旁点击“添加图片”，选择照片或截图，预览后发送；手机可使用系统选图或拍照入口。点击缩略图可放大，发送前可移除。可以附带问题，也可以只发图片。图片草稿按会话隔离，切换会话不会发送到另一段对话；未发送草稿不会写入数据库，刷新页面会丢失。

如果会话存储连接失败，页面会显示“重试连接”和“开启临时聊天（不保存）”。没有打开会话时点击“添加图片”，会引导到这些入口；存储正常时则打开新对话窗口。只有用户明确勾选保存后才写数据库，临时聊天是默认值。重试连接不会清除当前临时聊天或未发送的图片；已知存储故障期间，临时回复完成后不再为刷新已保存会话列表而额外等待数据库。临时聊天的图片随服务进程结束而消失。

- 支持 JPG、PNG 和 WebP，单个原文件最多15MB、4000万像素，每次最多3张。网页按照片方向压缩为最长边1600像素的 JPEG，并通过画布重新编码去除原文件 EXIF；送达服务端后每张最多1.5MiB。服务端另行检查 JPEG/PNG 签名、尺寸、MIME 和数量，不接受图片网址、SVG 或 HTML。压缩后的小字可能看不清，可截取重点重发。
- 保存会话的图片二进制存入 PostgreSQL `conversation_images`，与用户消息、Turn 在同一事务中提交；M2 快照只存图片ID、文件名和类型。刷新、重启及 M1 回退均能恢复图片关联。删除会话或用户时级联删除；JSON 导出包含图片，图片累计超过16MiB时明确拒绝导出，不静默裁剪。
- 临时会话的图片只在当前服务进程内存中保留，不写数据库；删除会话或重启后消失。临时图片合计最多64MiB，每段会话最多96张。图片读取接口复用登录和会话所有权校验，禁止跨会话取图，响应不缓存。
- `ChatApplication → PersistentConversationService/SilverLifeSession → AgentRuntime → ContextBuilder → OpenAICompatibleProvider`。模型请求使用 OpenAI 兼容的 `text` 和 `image_url` 内容块，图片以 Data URL 发送给当前配置的模型服务；不会变成一段 Base64 文字提示词。每轮最多保留最近6张原图，按每张4096 token作保守预算估算（不是供应商实际计费）。历史图片被预算排除时保留文字并标明原图未包含，原存储记录不变。
- 带新图片的请求直接交由 Agent 处理，不增加文字分类模型调用，不自动续跑只支持文字输入的 Workflow，也不提供 `startWorkflow`。图片内容不能批准工具写入，图片分析不自动建立画像或健康记录，保存仍走原确认机制。需要继续任务卡时，先根据图片核对信息，再在卡片中补充文字。

`.env` 中的 `LLM_MODEL` 必须对应真正支持图片输入及 OpenAI 兼容多模态消息的模型，`LLM_BASE_URL` 和 `LLM_API_KEY` 仍使用原配置。上传功能不能把纯文本模型变成视觉模型；若服务拒绝图片请求，界面会提示核对模型能力，不自动降级成猜测图片内容。无需新增 MCP。

阿里云 `deepseek-v4-flash-0731` 是已知纯文本快照，应用会在模型调用之前返回“图片已经收到，但当前回复模型不支持看图”。使用支持图片的主模型后，Runtime 明确标记本轮上传数量，要求优先读取当前附件；文件名或旧卡片不是识图依据。使用 `pnpm vision:check` 可对当前配置做一次真实图片内容和工具调用验证，见[环境配置](./configuration.md)。

验收：`pnpm exec vitest run tests/image-input.test.ts tests/chat-server.test.ts` 检查真实请求结构和边界；`pnpm memory:test:runtime` 检查数据库事务、进程重建、M1回退、隔离、导出与删除；`pnpm web:check` 检查浏览器选图、草稿切换、放大、刷新和手机布局。均使用合成图片及模拟模型，不认证真实模型的视觉识别能力。

`pnpm web:startup:check` 另以确定性故障模拟数据库不可用和单个 MCP 连接超时，点击真实选图按钮，验证明确选择临时聊天后仍可预览、发送图片；同时检查保存模式默认值、失败重试保留草稿、手机布局和页面错误，不依赖真实数据库。

### 组件阅读体验

对话仍是主入口，操作卡和业务结果嵌入产生它们的消息。正文采用17px字体；聊天、备忘录与长步骤共用安全的标题、编号列表、粗体、链接、代码和表格渲染。宽表格在组件内左右滚动，原文 HTML 与图片标记保持为文字，链接仅允许 HTTP/HTTPS。长回复先显示前段，展开时才创建全文节点，完整数据不会被截断。

菜单先按早餐、午餐、晚餐展示菜名，每道菜的食材和步骤独立展开；长菜谱先展示前三步，其余步骤按需查看。路线先展示当前方案的用时、距离与分段指引，地图另行点击加载；切换方案同步更新指标、步骤和保存时的方案编号，不重新调用模型或 MCP。卡片的导航、调整、保存按钮分组排列，在手机上自动换行。

日历在桌面并列展示月视图和所选日安排，手机按上下顺序显示，点击日期后滚动到当天安排；标出今天、节假日、调休和已有计划，所选日显示中文日期与星期。备忘录列表展示类型、标题、日期和内容摘要，点开可读完整正文并提出修改或删除确认。手机隐藏装饰头像，给正文和卡片留出更多宽度。

`web/presentation.js` 与 `web/presentation.css` 提供共用的阅读组件和样式；`agenda.js` 负责记录列表、日期与确认卡，`planning.js` 负责菜谱和路线。展开详情读取已保存结果，不再次请求模型或MCP；地图图片另行按需加载，见[地图说明](./planning.md#分层阅读与地图)。已有历史路线可以显示原文字，新查询才会获得新增的分段和绘图字段。

界面验收：`pnpm presentation:check`、`pnpm agenda:check`、`pnpm planning:check`、`pnpm web:check`。截图保存在 `artifacts/presentation/` 和 `logs/agenda-check/`，均使用合成业务内容。

## 代码与调用链

| 文件                                                                                                   | 职责                                                            |
| ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| [web/index.html](../../web/index.html)、[app.js](../../web/app.js)、[styles.css](../../web/styles.css) | 无构建步骤的响应式聊天界面                                      |
| [app/web.ts](../../src/app/web.ts)                                                                     | `.env`、HTTP 启动、真实/演示模式、Trace、退出清理               |
| [app/chat-server.ts](../../src/app/chat-server.ts)                                                     | 本机 HTTP 边界、受保护 API、SSE、断线取消与固定错误信息         |
| [app/chat-application.ts](../../src/app/chat-application.ts)                                           | 会话、请求防重、每会话审批、偏好与导出接口                      |
| [app/runtime-factory.ts](../../src/app/runtime-factory.ts)                                             | 共用模型/工具索引，每会话独立 Runtime、Workflow 与审批          |
| [app/persistent-memory.ts](../../src/app/persistent-memory.ts)                                         | 组装已有 M1～M5，绑定可信用户                                   |
| [app/session.ts](../../src/app/session.ts)                                                             | `run()` 恢复提交上下文，`handle()` 保留原有 Agent/Workflow 路由 |
| [memory/runtime-context.ts](../../src/memory/runtime-context.ts)                                       | 每轮加载当前画像；仅显式开启时加载 M4 历史投影                  |
| [agent/memory-context.ts](../../src/agent/memory-context.ts)                                           | 严格 JSON 校验、低信任提示和临时消息                            |
| [agent/context.ts](../../src/agent/context.ts)、[runtime.ts](../../src/agent/runtime.ts)               | 把临时资料纳入模型请求与预算，返回的原始历史保持独立            |

```mermaid
sequenceDiagram
  participant UI as 浏览器
  participant App as ChatApplication
  participant Store as PersistentConversationService
  participant Session as SilverLifeSession
  participant Agent as AgentRuntime / ContextBuilder
  participant DB as PostgreSQL M1～M4
  UI->>App: 输入、服务端会话 ID、requestId、是否回忆
  App->>Store: 可信 principal 和本次请求
  Store->>DB: M1 创建 pending + 用户消息
  Store->>DB: M2 恢复快照；失效时回退 M1
  Store->>DB: M3 当前画像；可选 M4 历史
  Store->>Session: run(input, committedHistory, memoryContext)
  Session->>Agent: 原有工具、策略与 Workflow 分流
  Agent->>Agent: 仅模型请求添加临时低信任资料；计入预算
  Agent-->>Session: 原始消息 + ContextState
  Session-->>Store: 可见回复 + 完整规范消息
  Store->>DB: 同事务提交 M1 回复和 M2 快照
  Store-->>UI: 完成后才返回保存成功的回复
```

M3/M4 投影不会拼到系统提示、假用户消息或 M2 状态里。ContextBuilder 只在模型请求中放置一个带明确数据标签的 assistant 消息；单项最多 6000 字符，包装后最多 10000 字符，同时受总 Token 估算预算控制。可选记忆放不下时先省略记忆，当前用户轮次和工具协议继续完整保留。`ContextBuildResult.memoryIncluded` 可供调用者检查。

用户本轮可见回复与 M2 最后一条 assistant 消息绑定；Workflow 的补充问题按一次完成的对话回复提交，实际 Workflow 可以继续等待。B3 已为保存会话接入 PostgreSQL Checkpoint，明确等待/ready 的任务可以恢复，执行结果不确定的步骤先核查；临时会话仍使用内存。外部写 Guard 仍在进程内，不承诺跨进程外部写操作 exactly-once。

Workflow 交接已改为读取正式恢复历史；本轮 M3/M4 临时资料也可以供 Workflow LLM 参考。Agent 对业务结果和保留的 MCP 结果使用轻量目录、按需本地读取，避免反复调用外部服务；预算和恢复限制见[当前结果衔接](./session-result-memory.md)。

## CLI 接入

```dotenv
AGENT_MEMORY=1
WEB_USER_ID=local_user
# 可选：填已有会话 ID；留空创建新的 CLI 对话
AGENT_SESSION_ID=
```

```powershell
pnpm agent
```

启动显示当前数据库会话 ID。`/recall 问题` 开启本次跨会话检索；`/reset` 在保存模式下建立新会话，保留旧记录；Ctrl+C 取消当前请求。未启用 `AGENT_MEMORY=1` 时，原 CLI 行为和测试保持有效。

## 边界与失败行为

- 默认是**本机单用户应用**，只监听 `127.0.0.1`，校验 Host / Origin、HttpOnly Cookie、CSRF 和 CSP。本地模式启动时生成访问令牌，终端打印带 `?token=` 的链接。HTTPS 模式使用独立账号、数据库登录会话及 Secure Cookie，服务端从 Cookie 解析所有者。部署说明及真实设备推送验收见 B2 模块。
- 网页默认使用**临时会话**，只有用户在新对话窗口显式勾选“保存这段对话”才写入数据库。打开数据库时幂等检查 Memory v4 和业务 v6 迁移。数据库连接失败时提示错误，用户仍可显式新建临时聊天。删除会话会同时撤销该会话下尚未确认的业务草稿。
- 本地令牌是单用户边界，不隔离同一进程内的多个浏览器标签或共用电脑上的其他浏览器；需要设备级凭据隔离时应使用远程登录模式，每台设备独立持有 Cookie 与 CSRF。
- 每个会话有独立 Handoff、Workflow、工具缓存和审批；启动时 MCP 目录及工具 Embedding 索引只建一次。M3 默认读取和 M4 显式检索没有新模型调用。
- 临时会话以 requestId 防重；保存会话使用 M1 防重和租约。网页不会因网络断线或错误自动重发；结果未确认时应先查看记录。取消的部分结果不推进 M2 快照，M5 后台清理没有自动启用。
- Agent 或 Workflow 报告外部写入结果未知，或同一写入因该状态被拦截时，当前网页聊天流显示核对提示。请到原服务查看记录，再联系管理员。只有可信宿主在确认外部状态后才能用同一运行实例的 `ToolWriteGuard.reconcile` 解除拦截。提示随当前聊天流显示，刷新后的历史消息不保存这条提示。
- 聊天 API 请求最多 64 KiB，文本最多 16000 字符；M1 可见回复和 M2 快照继续使用已有上限。当前界面每次加载最近 50 条消息，可向前翻页；会话和偏好列表也按 50 条分页。大量数据导出继续遵守 M5 条数上限。
- 前端将用户、模型、工具文本渲染为 DOM 文本节点，支持有限的标题、列表、粗体和表格，不执行原文 HTML。Trace 仍落盘且只保存既有元数据，不输出聊天正文到控制台。

## 验证

```powershell
# 离线 HTTP 安全、审批、取消、记忆预算与消息隔离
pnpm exec vitest run tests/chat-server.test.ts tests/runtime-memory-context.test.ts tests/cli.test.ts

# 实际 PostgreSQL 与 Runtime/Workflow 接入
pnpm memory:test:runtime
pnpm memory:test

# 专用测试库 + 已安装 Edge/Chrome/Chromium 的真实浏览器
# 可通过 WEB_BROWSER_PATH 指定可执行文件；不下载浏览器
pnpm web:check

pnpm release:check
```

浏览器验收只使用合成用户、Fake Provider、真实 Policy/Executor 与专用 `_test` 库；执行后清理自身用户，截图在忽略的 `logs/web-check/`。`playwright-core` 只为开发验收使用，不增加生产前端框架或浏览器运行时依赖。

2026-10-21 已完成浏览器桌面/手机布局、保存后刷新恢复、偏好创建/遗忘、审批通过/拒绝、取消、数据导出及主动跨会话召回；四项真实 SQL 接入测试全部通过，`pnpm memory:test` 全量 **71/71 通过**。另用当前 `.env` 实际初始化模型、MCP 和工具索引，通过临时会话完成一次真实模型回复并清理该临时会话；没有把真实 Smoke 输入写入业务数据库。这不等于逐个复验所有第三方工具或生产部署。
