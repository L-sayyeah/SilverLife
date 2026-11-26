# Runtime 工具搜索与动态加载

## 本轮范围

`AgentRuntime` 支持注入 `ToolDiscovery`，由当前 Run 接收 `searchTools` 请求、检索工具名，并在下一次模型调用提供新工具的完整参数 Schema。CLI 已支持通过环境变量装配真实 Embedding 检索后端。

业务工具仍在启动时注册到 `ToolRegistry`。本轮“加载”指改变模型可见的工具集合，不是运行时导入代码、连接任意 MCP Server 或注册模型生成的工具。

## CLI 接入和实际验证

CLI 和检查脚本会自动加载项目根目录 `.env`，配置一次即可。以下 PowerShell 写法用于临时覆盖配置：

```powershell
$env:EMBEDDING_WORKSPACE_ID = '你的业务空间ID'
$env:EMBEDDING_API_KEY = '你的百炼API-Key'
$env:EMBEDDING_MODEL = 'qwen3.7-text-embedding'
$env:EMBEDDING_ENDPOINT = "https://$($env:EMBEDDING_WORKSPACE_ID).cn-beijing.maas.aliyuncs.com/compatible-mode/v1/embeddings"
```

`HttpEmbeddingProvider` 使用完整 HTTP Endpoint，不自动补 `/embeddings`。入口先加载 `.env`，配置模块再从当前进程环境读取，终端变量优先。CLI 只直接读取 `EMBEDDING_ENDPOINT`、`EMBEDDING_API_KEY`、`EMBEDDING_MODEL`；Workspace ID 用于在上面的 PowerShell 中构造地址。`.env` 中需要保存完整地址，不执行 PowerShell 拼接表达式，详见 [环境配置](./configuration.md)。

先运行独立 Runtime 检查：

```powershell
pnpm tools:discovery:check
```

这条命令调用真实 Embedding 服务，但使用脚本化模型和两个本地确定性工具，因此不需要 `LLM_*` 或高德 Key。它会验证：为工具建立真实向量索引 → 第一次模型请求只看到 `searchTools` → 真实语义查询选中 `echoText` → 下一轮提供 Schema → 通过 Policy/Executor 原样回显文字。只有收到正确结果且恰好完成 3 个脚本模型轮次、2 次工具调用才显示通过。

该检查不会验证真实聊天模型的工具选择质量，也不会查询高德天气。语义检索选错工具、索引构建失败或执行链路失败均设置非零退出码。

然后保留现有 `LLM_API_KEY`、`LLM_MODEL`、可选 `LLM_BASE_URL`；查询高德时还需保留 `AMAP_MAPS_API_KEY`：

```powershell
$env:AGENT_TRACE = '1'
pnpm agent
```

启动后应显示 `Semantic tool search enabled (N indexed tools)`。启用 Trace 时还会显示本次日志文件路径，事件写入 `logs/trace-<sessionId>.jsonl`，详见 [Trace 文件日志](./trace-logging.md)。输入“请使用高德工具查询北京市天气”，终端显示调用摘要（具体本地工具名带哈希）：

```text
[ToolCall] searchTools
[ToolCall] mcp_amap_maps_weather_...
```

对应 JSONL 文件中可查看 `type: "tools_exposed"`、`source: "search"` 等详细事件。模型搜索时可能加载多个候选；下一轮只允许调用已提供 Schema 的工具。真实聊天模型也可以直接回答不需要工具的问题。

`src/app/tool-discovery.ts` 在 Native、Skill、Workflow 和 MCP 工具全部注册之后装配后端。启动时仅将 Policy 可调用工具的名称、可信描述和参数字段摘要发送给 Embedding；写工具还要求存在审批处理器。搜索时向 Embedding 发送模型提出的检索文本。索引在每次 CLI 启动时重建，进程内复用。

三个环境变量均未配置或均为空白时，CLI 沿用之前直接提供全部可调用工具的行为。只配置一部分时明确报错；配置完整但向量索引初始化失败时，终止启动并清理已建立的 MCP 连接，不切换到其他检索后端。

CLI 当前显式配置：总可见工具上限 12（包含常驻 `searchTools`）、初始业务工具 0、每 Run 最多 6 次主动搜索、单次检索等待 30 秒。Agent 每 Run 最多 16 次模型请求、32 次工具调用；搜索也计入工具次数。这些调用预算与 Runtime 共用 `src/config/limits.ts` 中的 `DEFAULT_EXECUTION_LIMITS`。当前后端使用向量相似度排序，尚未装配 `LLMToolReranker`。

## 手动装配 Runtime

在已有工具 Registry 中注册搜索工具，并将其只读策略合并进原有 Policy：

```typescript
import { AgentRuntime } from "../../src/agent/runtime.ts";
import { PolicyEngine } from "../../src/policy/engine.ts";
import { createSearchToolsTool, SEARCH_TOOLS_NAME } from "../../src/tools/discovery/search-tool.ts";

registry.register(createSearchToolsTool());

const policyEngine = new PolicyEngine([
  ...existingPolicyRules,
  { toolName: SEARCH_TOOLS_NAME, effect: "read" },
]);

const agent = new AgentRuntime(provider, registry, {
  ...existingRuntimeOptions,
  policyEngine,
  toolExposure: {
    discovery, // 实现 ToolDiscovery 接口的检索后端
    maxActiveTools: 12,
    agenticSearch: {
      maxInitialTools: 0,
      maxSearchCallsPerRun: 6,
      searchTimeoutMs: 15_000,
    },
  },
});
```

`discovery.discover(query, { limit, eligibleToolNames, signal })` 返回工具名称数组。可以注入既有 `createSemanticToolDiscovery(retriever)`；Embedding 和重排序的服务配置由调用方负责。Runtime 不访问外部 Embedding 或额外创建模型 Provider。

CLI 使用 `prepareToolDiscovery()` 同时构建后端并注册搜索工具；使用这个工厂时不再额外调用 `registry.register(createSearchToolsTool())`。

`eligibleToolNames` 只包含本 Run 已注册、Policy 允许调用、尚未加载的工具。写工具只有配置了审批处理器才进入候选目录；执行时还会通过 Executor 单独审批。检索后端返回的未知、禁用、重复或超额名称会被过滤。

没有配置 `toolExposure` 时，保留原来直接提供全部可调用工具的行为。仅配置 `toolExposure`、不配置 `agenticSearch` 时，支持按用户输入进行初始检索，不执行模型主动搜索的 Host 处理。

## 常驻与调用时序

开启 `agenticSearch` 后，Runtime 自动将 `searchTools` 加入常驻工具集合。它必须已注册且被 Policy 允许，否则当前 Run 明确失败。`alwaysVisibleToolNames` 可额外指定需要常驻的核心工具；这些工具同样占用 `maxActiveTools`。

以 `maxInitialTools: 0` 为例：

1. 第一次模型请求只提供常驻工具，默认就是 `searchTools`。
2. 模型调用 `searchTools({ query: "查询城市天气" })`。
3. Executor 完成 Policy、参数和工具结果预算检查，生成专用请求标记。
4. Runtime 仅处理该工具的成功标记，调用检索后端，校验候选工具名称。
5. Runtime 返回 `{ ok: true, data: { status: "loaded", loadedTools: [...] } }`，再提交本 Run 的可见集合变化。
6. 下一次模型请求携带常驻工具和新加载工具的 Schema。
7. 模型调用已加载工具，由原有 Executor 执行；MCP 工具也沿用相同链路。

工具按 Registry 顺序提供，加载后在当前 Run 内保留。`searchTools` 在槽位满或搜索次数耗尽后依然可见。每个 Run 独立保存集合和计数，并发 Run 互不影响。Session 可显式传入 Host 保存的已加载工具名，在下一次 Run 恢复仍被 Registry、Policy 允许的工具；不从历史 ToolResult 正文恢复权限。

## 会话内复用与响应速度

`SilverLifeSession` 将成功 Run 返回的 `activeToolNames` 与既有 Context 缓存一并保存，下一轮通过 `AgentRunOptions.activeToolNames` 传回 Runtime。恢复只读取当前 Registry 的 Schema，不执行工具、不请求 Embedding 或额外调用模型。上轮只加载但尚未使用的工具也可恢复，例如步行查询时一并加载的公交工具。

工具名按加载和使用时间排序，恢复时优先选择最近的工具。默认最多恢复 8 个业务工具，在可见容量允许时预留 3 个新加载位置；常驻工具另计。仍受总可见工具和输入 Token 预算约束。`/reset` 清空会话缓存；失败或取消的 Run 不提交新的加载集合。未传入历史与缓存时，各 Run 仍完全独立。

从 PostgreSQL M2 恢复会话时，进程内工具集合可能为空。Runtime 同时读取已保存的助手消息中的结构化 `toolCalls`，恢复最近调用过、且当前 Registry / Policy 仍允许的工具规格；显式缓存提供的最近工具优先。此步骤不调用 Embedding 或模型，不执行工具，也不代表批准写操作。工具结果正文中伪造的 `loadedTools`、`approved` 等字段不会参与恢复，禁用或移除的工具不会重新暴露。

模型直接调用本轮未暴露的工具时仍整批拦截，并以 `run_failed.errorType=ToolNotExposedError` 记录；界面显示工具尚未加载的具体提示，避免与数据库提交不确定混淆。

`src/tools/result-cache.ts` 提供每个 Session 私有的有界读缓存：最多 32 条，每条序列化结果最多 16,000 字符。缓存按工具实例、当前 Schema 和完整参数匹配，参数对象键顺序不影响命中，参数值不做模糊合并。缓存规则由可信应用显式登记；CLI 仅为高德地址解析启用 5 分钟复用。

缓存读取位于 Executor 的当前 Policy、JSON 和 Schema 校验之后；写工具始终走审批与实际执行。命中后仍生成带本次调用 ID 的结果，计入工具次数与结果预算，Trace 标记 `cached: true`。失败、取消、不可复用数据和被结果预算截断的首次响应不会填充缓存；Session 失败或取消时清空读缓存。缓存实例只在当前 Session 存活，重置、刷新或重新创建 Session 后重新查询。

模型可以直接复用历史中适用的成功坐标，省去整个地址解析轮次；模型仍重复提出相同查询时，缓存减少远程请求。切换交通方式仍通过对应路线工具查询新结果。当前实现没有额外的实体提取模型或后台预加载链路。

一个模型响应中的整批 ToolCall 必须属于生成该响应时已经提供的工具集合。同一批次不能先搜索，再猜测并调用尚未提供 Schema 的工具；违反时在执行整批工具之前报告协议错误。

## 预算与失败行为

- `maxActiveTools` 默认 12，可取 1～32，包含常驻工具。槽位满时返回 `capacity_reached`，不调用后端、不挤掉常驻工具。
- `limit` 默认 3、最大 5；检索没有匹配工具时返回 `no_match`。
- `maxSearchCallsPerRun` 默认 6，可取 1～32；有效搜索请求消耗此预算，包括失败和满槽请求。超出后返回 `TOOL_SEARCH_LIMIT`，工具继续常驻。
- `maxInitialTools` 为 0 时不做初始检索。未指定时，主动搜索模式会为后续加载预留一个空位，其余位置可用于初始检索；没有主动搜索时使用剩余位置。初始检索不消耗模型主动搜索次数。
- `searchTimeoutMs` 默认 15000，上限 120000，同时限制初始检索和主动搜索。主动检索失败或超时返回脱敏的 `TOOL_DISCOVERY_FAILED`；初始检索失败会结束当前 Run。
- 用户取消会立即停止等待检索，并向后端传播 AbortSignal。不遵守取消信号的后端不能把迟到结果写入当前 Run 或其他 Run。
- 搜索调用计入原有工具次数和累计结果预算。Host 结果复用 `ToolExecutor.formatResult()` 的序列化和输出预算；加载名称结果被截断时不提交工具集合变化。
- 新增 Schema 参与 ContextBuilder 输入预算检查和压缩。Schema 本身无法容纳时明确失败，不发送超预算模型请求。

工具层的 `ToolSpec` 定义位于 `src/tools/registry.ts`，原有 `llm/provider.ts` 导出入口保留兼容。重排序器通过本地最小接口接收模型能力，避免 `tools → llm` 依赖，不改变项目架构规则。

## 观测与验证

`tools_exposed` Trace 包含 `source`（`initial` 或 `search`）、工具名和可选 `toolCallId`，不包含查询文本、参数或结果正文。原有 Policy 审计和工具执行 Trace 保留。

`tool_finished` 包含 `ok`、`outputChars`，缓存命中时附带 `cached: true`，失败时还附带符合固定格式的 `errorCode`，不记录错误正文。`run_finished.status: completed` 只表示模型正常给出最终答复，不能代替业务工具成功检查。

```powershell
pnpm exec vitest run tests/agentic-search.test.ts tests/mcp-harness.test.ts
pnpm exec vitest run tests/tool-discovery.test.ts tests/cli.test.ts
pnpm check
```

测试使用脚本化模型和 Fake 检索/MCP 后端，覆盖下一轮加载、常驻、搜索次数与槽位限制、Policy、审批、伪造标记、取消、超时、Run 隔离、输出与 Schema 预算，以及搜索后通过真实 Runtime/Executor 调用 MCP 适配工具。测试不验证外部 Embedding 的召回质量，也不调用真实 LLM 或高德服务。

多阶段步行查询回归覆盖 7 次模型请求、9 次工具调用、3 次搜索，以及先加载三个路线工具后继续加载地址解析和 POI 工具，验证新默认值不会被 Runtime 中的旧配置覆盖。远端 Schema 来自目录快照，响应为离线合成数据；CLI 测试另核对启动时传入的新调用次数。

CLI 新增集成测试使用真实 `HttpEmbeddingProvider`、向量检索器、AgentRuntime、Policy、Executor 和 MCP Adapter，仅模拟 HTTP 响应和 MCP Peer，验证天气工具在下一轮才出现、原始四天天气结果成功返回，以及索引失败时连接清理。额外回归覆盖缺少向量的响应被拒绝、候选在 topK 之前按当前 Run 的允许集合筛选。
