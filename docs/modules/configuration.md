# 项目环境配置

## 使用方式

将配置保存到项目根目录 `D:\workspace\SilverLife\.env`。可以参考根目录的 `.env.example`；已有 `.env` 时直接编辑，无需覆盖或重新复制。

启动和真实服务检查会先通过 [`src/config/env.ts`](../../src/config/env.ts) 加载 `.env`，再创建 Provider、MCP 连接和工具索引：

```powershell
pnpm agent
pnpm web
pnpm embedding:check
pnpm llm:check
pnpm vision:check
pnpm tools:discovery:check
pnpm mcp:amap:check
pnpm mcp:howtocook:check
pnpm mcp:usda:check
pnpm memory:check
pnpm exec tsx scripts/amap-list-tools.ts
pnpm eval:tools --mode live --case "W01,R01,M01"
```

不需要在每个新终端重复设置所有变量。加载器从自身模块位置确定项目根目录，源码运行和构建后的 `dist/config/env.js` 都指向同一个根目录 `.env`，不会搜索父目录。CLI 的 Skill、日志及评测数据路径仍按照原有规则解析，运行命令时继续使用项目根目录。

## 优先级和格式

`pnpm llm:check` 只发送一次最小模型请求，不连接 MCP、Embedding 或数据库。失败时输出固定 `LLM_*` 错误码，免费额度暂停、认证、访问权限、限流、网络和服务错误分别提示；不会输出远端响应正文或密钥。

`pnpm vision:check` 使用当前 `LLM_*` 配置，发送一张随机排列六个色块的合成图片，要求模型通过工具调用返回实际颜色顺序；仅在顺序和协议均正确时通过。只调用一次模型，不连接MCP或数据库、不执行返回的工具、不发送真实照片。它会使用模型服务额度，可用于确认端点和模型实际支持图片，不能用普通文字请求的成功代替。

看图和普通聊天共用 `LLM_MODEL`。例如使用百炼时，可以设置为支持图像和 Function Calling 的 `qwen3.8-flash`；阿里云的 `deepseek-v4-flash-0731` 快照只接受文字，收到附件时应用会明确提示配置视觉模型，不将其说成用户未上传。能力来源：[百炼视觉模型](https://help.aliyun.com/zh/model-studio/vision-model/)、[DeepSeek 模型说明](https://help.aliyun.com/en/model-studio/deepseek-v4-flash)。修改配置后需重启 `pnpm web`，已运行的服务保留启动时的模型配置；终端中的旧 `LLM_MODEL` 仍优先于 `.env`。

1. 当前进程已有的终端/CI 环境变量优先。
2. `.env` 只补充尚未定义的变量；已有空字符串也不会被覆盖。
3. 没有 `.env` 时可继续使用终端或 CI 配置；文件存在但读取失败时终止启动。

比如 `.env` 设置了 `AGENT_TRACE=1`，可以临时关闭：

```powershell
$env:AGENT_TRACE = '0'
pnpm agent
```

删除终端变量会重新使用 `.env` 中的值，而不是禁用该功能。修改 `.env` 后重新启动命令。加载器不打印配置内容，支持 UTF-8、BOM、CRLF、注释及引号；使用已有的 `dotenv` 依赖。

`.env` 是键值配置文件，不执行 PowerShell。Endpoint 需要写完整地址，不支持 `$($env:EMBEDDING_WORKSPACE_ID)`、`${EMBEDDING_WORKSPACE_ID}` 或 shell 命令展开。直接把业务空间 ID 替换进地址后保存；`EMBEDDING_WORKSPACE_ID` 本身不会自动生成 Endpoint。

## 配置项

| 配置                                                                                           | 用途                                                                                                        |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `LLM_API_KEY`、`LLM_MODEL`                                                                     | CLI 必需的聊天模型配置                                                                                      |
| `LLM_BASE_URL`                                                                                 | 可选的兼容接口 Base URL，默认 `https://api.openai.com/v1`                                                   |
| `INTENT_ROUTING_MODE`、`INTENT_ROUTING_TIMEOUT_MS`                                             | 网页混合路由默认hybrid、6000ms；rules关闭语义识别                                                           |
| `INTENT_ROUTING_MODEL`、`INTENT_ROUTING_THINKING`                                              | 可选轻量路由模型（默认复用LLM_MODEL）及auto/off/inherit思考设置；详见[混合路由](./hybrid-intent-routing.md) |
| `ANSWER_JUDGE_MODEL`、`ANSWER_JUDGE_BASE_URL`、`ANSWER_JUDGE_API_KEY`、`ANSWER_JUDGE_THINKING` | 独立评测命令使用的评审配置，默认继承LLM；详见[回答质量评测](./answer-quality-evaluation.md)                 |
| `EMBEDDING_API_KEY`、`EMBEDDING_MODEL`、`EMBEDDING_ENDPOINT`                                   | 三项全部配置后启用语义工具搜索；Endpoint 包含完整路径                                                       |
| `AMAP_MAPS_API_KEY`                                                                            | 非空时启用高德 MCP；后端可复用 Web服务 类型 Key 获取路线地图图片                                            |
| `AMAP_STATIC_MAP_KEY`                                                                          | 可选的地图图片专用 Web服务 Key；留空复用 `AMAP_MAPS_API_KEY`，不发送至浏览器                                |
| `WEB_ROUTE_MAP_IMAGES`                                                                         | 默认关闭地图图片，只展示路线卡和高德导航入口；显式设为 `1` 才启用可选图片加载                               |
| `HOWTOCOOK_MCP_URL`、可选 `HOWTOCOOK_MCP_TOKEN`                                                | 菜谱 MCP 完整地址和可选 Bearer Token                                                                        |
| `USDA_MCP_URL`、可选 `USDA_MCP_TOKEN`                                                          | 营养 MCP 完整地址和可选 Bearer Token                                                                        |
| `AGENT_TRACE`、可选 `AGENT_TRACE_FILE`                                                         | 值为 `1` 时启用文件 Trace，可指定日志路径                                                                   |
| `DATABASE_URL` 或 `DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD`                                | PostgreSQL M1～M5 独立命令连接配置，非空 URL 优先                                                           |
| `DB_SSLMODE`、`DB_POOL_MAX`、`DB_QUERY_TIMEOUT_MS`                                             | 可选数据库 TLS、连接池与查询超时配置                                                                        |
| `TEST_DB_NAME` 或优先的 `TEST_POSTGRES_URL`                                                    | 仅数据库集成测试使用的专用库，库名以 `_test` 结尾；前者复用现有连接信息                                     |

是否必需、Schema、预算、审批及网络失败行为仍由各模块校验。仅加入 `.env` 不会改变工具白名单、Policy 或预算。`.env` 已由 `.gitignore` 排除，`.env.example` 仅提供空配置模板。

数据库配置由 `memory:*`、网页的保存会话和显式开启 `AGENT_MEMORY=1` 的 CLI 使用。配置数据库时网页默认创建保存会话，新建对话可取消勾选保存以使用临时聊天；未配置数据库时默认临时聊天，连接失败时提示错误，不自动降级。`WEB_USER_ID` 指定本机唯一用户，`WEB_PORT` 默认 3210，`AGENT_SESSION_ID` 可恢复该用户的 CLI 会话。具体启动、授权及临时记忆区见 [聊天界面](./chat-interface.md)，独立验证命令范围见 [PostgreSQL M1](./postgres-memory.md)。

M5 备份与恢复沿用该连接，远程 PostgreSQL 不要求本机运行数据库服务。可选 `PG_BIN_DIR` 指定客户端工具目录，`MEMORY_BACKUP_DIR` 指定备份路径；恢复须显式设置 `MEMORY_RESTORE_DB_NAME`、`M5_RESTORE_ACK`、`BACKUP_FILE`。具体命令与保护范围见 [M5 配置](./postgres-memory-reliability.md)。

## 测试边界

模型连接可单独运行 `pnpm llm:check`，该命令使用当前 `.env` 发送一次基础请求，不初始化 MCP 或修改数据库。连接超时、等待回复超时、网络中断、无效响应及截断回答分别以固定错误码报告；Trace 沿用 `errorCode` 元数据字段，不记录远端正文、密钥或地址。普通聊天遇到这些模型故障时显示对应回复服务提示，避免落入通用的“操作结果未确认”说明。失败后不自动重试，部分 ToolCall 不会执行。

B2 后台提醒使用相同数据库配置和独立 `pnpm reminders:worker`；`PUSH_VAPID_*` 控制可选浏览器推送，`WEB_PUBLIC_ORIGIN` / `WEB_LOGIN_NAME` / `WEB_AUTH_PASSWORD_HASH` 控制可选个人 HTTPS 部署。生成凭据、启动步骤及真实设备验收见 [B2 提醒模块](./reminders.md)，这些可选项留空时仍采用本机模式。

配置加载只在 CLI 与真实服务脚本入口显式执行，普通模块导入没有自动读取磁盘的行为。`pnpm test`、离线 `eval:tools`、`eval:runtime`、`eval:safety`、`eval:workflow`、`eval:context`、`eval:observability` 和 `release:check` 不主动加载本机 `.env`，避免配置真实 Key 后影响离线测试或意外连接服务。

[`tests/env.test.ts`](../../tests/env.test.ts) 使用临时文件验证格式、覆盖优先级、缺失文件、读取失败及无配置输出；[`tests/cli.test.ts`](../../tests/cli.test.ts) 验证加载发生在读取模型配置与初始化 MCP 之前，并隔离本机 `.env`。

```powershell
pnpm exec vitest run tests/env.test.ts tests/cli.test.ts
pnpm check
```
