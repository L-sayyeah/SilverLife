# CLI Trace 文件日志

## 开启

保留现有模型、Embedding 和 MCP 配置，在项目根目录的 PowerShell 中运行：

```powershell
$env:AGENT_TRACE = "1"
pnpm agent
```

CLI 为本次会话创建 `logs/trace-<sessionId>.jsonl`，启动时显示一次完整日志路径。既有 Trace 事件写入文件，终端保留对话、审批、工具调用摘要和普通错误提示，不再输出 `[trace]` 事件正文。默认 `logs/` 目录已加入 Git 和格式检查的忽略列表。

合并配置后 `AGENT_TRACE` 不为 `1` 时不开启文件日志；单独设置文件路径不会自动开启。CLI 会先加载项目根目录 `.env`，终端变量优先，详见 [环境配置](./configuration.md)。

## 自定义路径与查看

```powershell
$env:AGENT_TRACE = "1"
$env:AGENT_TRACE_FILE = "logs/agent-trace.jsonl"
pnpm agent
```

相对路径从当前工作目录解析，父目录自动创建；指定已有文件时追加写入。没有自定义路径时，每次 CLI 启动使用新的会话 ID 和日志文件，同一会话的多轮请求保存在同一个文件中。

在另一个终端实时查看上述自定义文件：

```powershell
Get-Content -LiteralPath "logs/agent-trace.jsonl" -Tail 30 -Wait
```

关闭日志后再启动 CLI：

```powershell
$env:AGENT_TRACE = "0"
pnpm agent
```

## 格式与生命周期

- UTF-8 JSONL，每行是一个完整 JSON 对象，可逐行 `JSON.parse`；正文不包含 `[trace]` 前缀。
- `timestamp` 是事件入队时的 UTC ISO 8601 时间戳（以 `Z` 结尾）。
- `loggerId` 标识写入器，`sequence` 在该写入器内从 1 递增；重开已有文件使用新的 loggerId，不保证跨写入器全局顺序。
- 父 Agent、Session 和 Workflow 共享文件，保留各事件已有的 `sessionId`、`taskId`、`runId`、`parentRunId`、`workflowId`、步骤、状态和计数。不同事件的字段各不相同。
- Provider 的 HTTP/网络失败使用固定 `LLM_*` 错误码；`run_failed`、`session_error` 可通过既有 `errorCode` 白名单记录原因，Workflow 保留相同固定码。远端正文、URL、凭证与供应商异常消息不进入 Trace。免费额度暂停会向用户显示具体原因。
- HTTP 404 单独记录为 `LLM_MODEL_OR_ENDPOINT_NOT_FOUND`，提示核对模型或接口配置；不把配置不可用解释为普通消息处理失败，也不自动切换模型或重试。
- 写入器按已知事件和元数据字段白名单筛选，不追加用户输入、工具参数、完整工具结果、回答正文或任意未知字段；异常标识符和包含已知密钥的值转换为稳定摘要，不调用 getter/toJSON。
- 日志按事件顺序异步写入，事件回调无需等待文件 I/O；正常 `/exit`、输入结束、初始化后的异常等退出路径会等待已入队记录写完并关闭句柄。
- 初始化文件失败时，在连接 MCP 前终止启动；运行期间写入失败只提示一次固定错误并设置非零退出码，不抛入 Agent/Policy 执行链路。强制终止进程时不能保证最后的排队记录落盘。
- 单条默认最多 16 KiB、排队最多 1 MiB（UTF-8 字节），超额事件不入队并报告一次；`snapshot()` 可查看写入数、丢弃数、排队字节及 I/O 失败。业务任务不会因日志故障自动重试。详见 [H5.5 门禁与 Trace 说明](./release-gate.md)。

## 代码与验证

- [`src/observability/trace.ts`](../../src/observability/trace.ts)：目录创建、追加、时间戳、顺序写入、错误隔离和关闭。
- [`src/app/cli.ts`](../../src/app/cli.ts)：读取开关及路径，将既有事件回调接入文件，并在退出时关闭。
- [`tests/trace.test.ts`](../../tests/trace.test.ts)：真实临时文件验证 JSONL、顺序、追加、关闭和故障处理。
- [`tests/cli.test.ts`](../../tests/cli.test.ts)：验证父 Agent 与 Workflow 事件关联、不输出终端 Trace、关闭开关及初始化失败清理。

```powershell
pnpm exec vitest run tests/trace.test.ts tests/cli.test.ts
pnpm check
```
