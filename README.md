# SilverLife

SilverLife 是面向能够使用智能手机、相对独立生活的老年人的 AI 生活助手。用户可以用自然语言聊天、查找菜谱和路线、管理日历与提醒，也可以在确认后保存健康记录和生活偏好。

项目使用 TypeScript 实现单一 Agent、运行时 Harness 和业务工作流，围绕工具调用、上下文预算、写操作确认和记忆恢复构建可执行的质量保障机制。

## 已有功能

- **聊天与记忆**。支持文字和图片输入。新对话默认临时，用户可选择保存对话，并查看、删除已保存的偏好。
- **日历与提醒**。管理日程、备忘录和提醒。用户核对操作卡后才提交相关写入。提醒支持站内通知，可选浏览器推送。
- **饮食与出行**。接入已配置的菜谱、营养和地图服务，生成菜单与路线。
- **健康记录**。在用户确认后记录血压等指标，并查看历史和趋势。健康回答限于科普与就医准备。
- **独立账号**。HTTPS 部署可开放自助注册。用户注册后自动登录，会话、记忆和业务记录按账号隔离。

社区活动发现、语音交互和自助找回密码尚未实现。真实设备推送、面向目标用户的可用性和线上容量需要分别验收。

## Agent 工程设计

| 模块     | 实现要点                                                                              |
| -------- | ------------------------------------------------------------------------------------- |
| 运行时   | 显式状态机推进模型与工具循环，限制每次 Run 的调用次数与结果量，传播超时和取消         |
| 上下文   | 按完整对话轮次选取消息，较早轮次可摘要压缩，按需省略过大工具正文并保留执行语义        |
| 工具执行 | Registry 与 TypeBox Schema 描述工具，ToolExecutor 统一校验、审批、执行和结果预算      |
| 工具发现 | 按当前 Run 控制工具曝光，可选用 Embedding 与 searchTools 搜索可信工具目录             |
| 写操作   | 用户确认卡、参数与版本绑定、数据库回执，以及会话内 unknown 写入防重                   |
| 工作流   | 固定步骤编排，Checkpoint 通过版本与 CAS 防止重复推进，明确 ready / executing 恢复边界 |
| 记忆     | M1 可见对话、M2 有界运行快照、M3 确认画像、M4 关键词历史检索和 M5 数据生命周期管理    |

系统使用 Node.js 24、TypeScript、PostgreSQL、TypeBox、MCP 和 Vitest。模型通过 OpenAI 兼容接口接入，语义工具发现由可选 Embedding 配置启用。

```mermaid
flowchart TD
  User[用户 / 浏览器 / CLI] --> App[身份与会话边界]
  App --> Session[Session 编排]
  Session --> Runtime[AgentRuntime]
  Runtime --> Context[ContextBuilder / 压缩]
  Context --> Model[模型提供方]
  Model --> Runtime
  Runtime --> Executor[ToolExecutor]
  Executor --> Policy[Policy / Schema / 审批 / 写守卫]
  Policy --> Tools[业务工具 / MCP]
  Tools --> Runtime
  Session --> Workflow[Workflow / Checkpoint]
  Workflow --> Executor
  App --> Memory[PostgreSQL 对话 / 画像 / 业务记录]
  Session --> Memory
```

完整模块和边界见[架构说明](ARCHITECTURE.md)。

## 本机快速开始

需要 Node.js 24 和 pnpm 10。在项目目录运行以下 PowerShell 命令。

```powershell
git clone https://github.com/L-sayyeah/SilverLife.git
cd SilverLife
pnpm install --frozen-lockfile
$env:WEB_DEMO_MODE = '1'
pnpm web
```

打开终端打印的**完整启动链接**。链接中的启动令牌只在本次服务运行期间有效，请保存在本机。演示模式使用预设回复，无需模型 API Key。临时聊天无需配置 PostgreSQL。

## 接入真实模型和数据库

复制环境变量模板，并在本机填写凭据。

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

| 配置                       | 用途                                            |
| -------------------------- | ----------------------------------------------- |
| `LLM_API_KEY`、`LLM_MODEL` | 模型凭据和模型名                                |
| `LLM_BASE_URL`             | 自定义 OpenAI 兼容 API 地址                     |
| `DATABASE_URL` 或 `DB_*`   | PostgreSQL 连接，用于会话、记忆、业务记录和账号 |
| 地图、菜谱、营养与检索配置 | 按需填写模板中的各服务变量                      |

从同一 PowerShell 窗口启动真实模式时，先清除演示设置，然后运行网页或终端入口。

```powershell
Remove-Item Env:WEB_DEMO_MODE -ErrorAction SilentlyContinue
pnpm web
# 或使用终端交互入口
pnpm agent
```

真实 API Key、数据库密码、访问令牌和私钥应保存在本机 `.env` 或部署环境变量中。`.env.example` 只用于说明字段和示例值。完整配置见[环境配置](docs/modules/configuration.md)。

地图、菜谱和营养工具根据配置启用，所需服务地址由使用者自行提供。跨会话聊天历史使用 PostgreSQL 关键词检索，工具发现可选的 Embedding 索引独立于聊天历史。

## HTTPS 与自助注册

将 HTTPS 反向代理指向 SilverLife 的回环监听地址，配置 PostgreSQL，并在服务器设置以下环境变量。把示例域名换成实际地址。

```dotenv
WEB_PUBLIC_ORIGIN=https://silverlife.example.com
WEB_ALLOW_SIGNUP=1
```

启动服务后，用户打开 HTTPS 域名首页，点击「注册账号」，自己设置账号和密码。注册成功后会自动进入聊天。需要后台处理到期提醒时，另行运行 `pnpm reminders:worker`。

部署、账号配置与提醒说明见 [HTTPS 部署](docs/modules/reminders.md#3-https-账号部署)。

## 数据与安全边界

- 默认临时聊天。显式选择保存后才持久化对话，业务写入通过确认流程处理。
- 远程模式从服务端登录会话绑定用户身份，数据读取和修改按所有者检查。
- 历史摘要、画像投影和工具返回作为低信任资料使用，不能自行授予工具执行权限。
- 写操作超时、取消或返回不确定时，可能进入 unknown，需要先核对实际结果。
- 健康回答用于科普和就医准备。健康安全独立评审、目标用户试用与线上容量仍需验证。
- Git 与 Docker 忽略本地环境配置、私钥、日志、备份和生成报告。示例配置使用空凭据或占位值。

## 开发与验证

项目使用 TypeScript、Node.js 和 PostgreSQL。Agent 通过统一工具执行器调用工具，写入受策略和审批约束。运行时、工具与工作流的分层见[架构说明](ARCHITECTURE.md)。

| 命令                     | 用途                                   |
| ------------------------ | -------------------------------------- |
| `pnpm check`             | 静态检查、架构规则、测试和构建         |
| `pnpm release:check`     | 完整检查及 H5 离线工程契约             |
| `pnpm web:startup:check` | 浏览器启动、临时会话恢复及注册表单验收 |
| `pnpm memory:test`       | 在专用 PostgreSQL 测试库中运行集成测试 |
| `pnpm eval:harness`      | 对比 Harness 能力组合并生成本地报告    |

离线门禁覆盖工程契约。真实模型效果、外部服务可用性和生产部署各自需要验证。

Harness 消融包含 30 条任务与 5 组配置，使用脚本模型和确定性工具。18 条任务衡量完成情况，另外 12 条单独衡量拒绝写入、重复写入和预算截停。数据集、指标定义与运行步骤见[消融实验说明](docs/modules/harness-ablation.md)。

PostgreSQL 集成测试需要配置独立的 `TEST_DB_NAME` 或 `TEST_POSTGRES_URL`，并使用符合项目校验规则的专用测试库。详见[数据库配置](docs/modules/postgres-memory.md)。

## 主要目录

```text
src/agent/       Agent Loop、状态机、上下文与压缩
src/tools/       工具注册、执行、缓存、写守卫和发现
src/policy/      工具策略与审批契约
src/workflow/    固定流程、步骤执行与恢复
src/memory/      会话、快照、画像、历史检索与数据治理
src/domains/     日历、提醒、健康和规划业务
src/mcp/         MCP 连接、发现、Schema 转换和适配
src/app/         CLI、网页服务与应用编排
src/eval/        自动化评测与离线故障验证
web/            聊天与业务组件界面
tests/          单元和集成测试
docs/           产品、架构决策、模块说明和验收步骤
```

开发约束见 [AGENTS.md](AGENTS.md)，模块文档和验收入口见[文档导航](docs/index.md)。
