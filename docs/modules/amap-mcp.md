# 高德 MCP 注册与验收

## 配置与运行

在项目根目录的 PowerShell 中运行：

```powershell
$env:AMAP_MAPS_API_KEY = "你的高德 Web 服务 Key"
pnpm mcp:amap:check
```

Key 来自高德控制台的 Web 服务应用。使用官方 [Streamable HTTP 接入地址](https://lbs.amap.com/api/mcp-server/gettingstarted)，通过 URL 查询参数传入 Key；不使用 Bearer Token。不要提交 Key，也不要分享含 Key 的 URL。CLI 和检查脚本先加载根目录 `.env`，终端环境变量优先，详见 [环境配置](./configuration.md)。

该检查只连接高德并查询北京市天气，不需要 LLM，也不启动 demo Server。输出包括：

- 远端工具名称和 `maps_weather` 的原始输入 Schema。
- 当前批准的全部 10 个工具的 Schema 预检结果；失败时输出具体工具名和脱敏后的本地校验原因。
- 通过白名单和 Schema 转换后生成的本地工具名称。
- 返回的 `isError`、内容类型、原始文本字符数和结果正文。
- 经过 Policy、参数校验、Adapter 与 Executor 预算控制的最终 ToolResult。
- 天气业务数据校验结果；只有所有检查通过才显示 `Smoke test passed`。

诊断输出会脱敏当前 Key；很长的诊断正文会标明显示截断，但执行和校验始终使用完整数据。检查失败会设置非零退出码并显示失败阶段，不打印可能包含凭据的底层异常。

然后，在同一终端保留原有 LLM 配置并启动 CLI：

```powershell
$env:LLM_API_KEY = "你的模型 Key"
$env:LLM_MODEL = "你的模型名称"
# 使用自定义模型服务时，保留已有 LLM_BASE_URL 设置
pnpm agent
```

仅配置高德时，按当前白名单应显示 `Loaded 11 approved MCP tool(s)`（demo echo 加 10 个高德工具）；同时启用 [HowToCook](./howtocook-mcp.md) 时为 16 个。输入“请使用高德工具查询北京市天气”。模型实际看到的是 `mcp_amap_maps_weather_...` 本地工具名，不应手动猜测哈希后缀。天气为读取操作，不弹出写入审批。配置了 Embedding 时还会显示向量索引就绪信息，工具由常驻的 `searchTools` 按需加载，详见 [Runtime 工具发现](./tool-discovery.md)。

没有设置 Key 或值为空白时，CLI 仅加载原有 demo MCP 工具。设置了 Key 后若高德连接、发现或 Schema 检查失败，会清理连接并终止启动。工具执行错误会作为失败 ToolResult 返回，不自动扩大权限或重试。

## 已核实的 Schema 和结果

用户于 2026-10-19 提供的真实 HTTP MCP 日志确认：

```json
{
  "type": "object",
  "properties": {
    "city": { "type": "string", "description": "城市名称或者adcode" }
  },
  "required": ["city"]
}
```

`city` 支持城市名称或字符串 adcode。该 Schema 没有声明 `additionalProperties: false`；转换器保留远端约束，不额外假定这一限制。

返回为一个 `text` 内容块，其中的字符串需再次 JSON 解析，得到 `{ city, forecasts }`。每条预报包含 `date`、`dayweather`、`nightweather`、`daytemp`、`nighttemp` 等字段。模型收到的最终形状是：

```text
{
  ok: true,
  data: {
    source: "mcp",
    serverId: "amap",
    toolName: "maps_weather",
    text: "天气 JSON 字符串"
  }
}
```

当前本地白名单批准 10 个只读工具：`maps_weather`、`maps_ip_location`、`maps_geo`、`maps_direction_driving`、`maps_direction_bicycling`、`maps_direction_walking`、`maps_direction_transit_integrated`、`maps_text_search`、`maps_search_detail`、`maps_around_search`。`maps_search_detail` 根据选定的 POI ID 获取位置，支持按名称和地址规划路线，无需用户复制坐标；没有新增 MCP 服务。远端发现的其他工具不会自动注册。工具说明、读写属性和审批要求来自本地可信配置。

真实目录还包含以下注解：`maps_text_search.citylimit.default = false`、`maps_around_search.strategy.default = 0`。转换器允许并忽略 `default`，不复制到模型 Schema，不自动填充参数，不改变类型、必填项或其他约束；服务端负责省略可选参数时的默认行为。未知验证关键字继续拒绝。

Manager 会校验整个批准目录，然后统一注册；任意批准工具的 Schema 不兼容都会停止该服务初始化。即使控制台刚打印的天气 Schema 正常，也可能因为另一个工具失败而终止。检查脚本现在会标明具体失败工具，例如 `schema validation (maps_text_search)`；全部预检通过时输出 `Approved schemas validated: 10`。

Adapter 文本上限已从 1600 提高到 64,000 字符，Executor 默认序列化结果上限从 2048 提高到 128,000 字符，Agent Run 工具结果累计上限为 256,000 字符，模型输入预算为 128,000 个估算 Token。CLI 使用相同默认值，配置集中在 [`src/config/limits.ts`](../../src/config/limits.ts)，详见 [内容预算](../decisions/0002-context-hardening.md)。诊断正文显示上限也提高到 128,000 字符。

用户日志中的完整四天预报已作为回归数据通过两层预算；另用超过 3 万字符的合成公交 JSON 验证 `searchTools → MCP → Executor → Runtime → 下一次模型请求` 完整保留，以及 Workflow 的大结果传递。合成数据不表示真实路线，仍需在本机重启 CLI 后重试实际公交规划。超出新预算的响应仍会被拒绝或标记超限。

## 地名路线规划与失败排查

原始路线工具的 `origin`、`destination` 要求经纬度字符串。网页的 `planRoute` 业务工具接收名称或地址：先搜索 POI，遇到多个校区或入口时展示名称/地址选择卡，选定后读取详情坐标，再调用路线工具；无需用户提供坐标。地理编码兼容 `results` 和 `geocodes`。详见 [规划模块](planning.md)。CLI 的原始工具接口继续要求模型先定位再调用。

原先常驻 `searchTools` 加三个路线候选会占满 4 个可见槽位，无法继续加载地址解析工具。当前默认可见数量提高到 12，搜索次数提高到 6；每轮 Agent 模型请求为 16 次、工具调用为 32 次，配置集中于 `src/config/limits.ts`。

`enableAmapGeocodeCache()` 为本地批准的只读 `maps_geo`、`maps_text_search`、`maps_search_detail` 登记缓存规则。相同 Session、相同完整参数的成功结果可复用 5 分钟；参数键顺序不影响命中，城市、地址和入口名称不同则分别查询。地理编码/详情要求有效经纬度 `location` 且没有显式业务错误；关键词搜索要求非空的真实 POI ID，空结果或异常文本不缓存。缓存容量也定义在 `src/config/limits.ts`。

Session 会恢复上轮已加载工具，模型可直接使用历史中的成功坐标。切换步行/公交时，路线工具仍实际调用高德；天气、路线和其他 MCP 工具未登记结果缓存。输入含“刷新”“重新查询”或“重新解析”时先清空读缓存，`/reset` 同时清空历史、加载状态和读缓存。缓存命中可在 Trace 中看到 `tool_finished.cached: true`，不增加额外的模型或 Embedding 请求。

Trace 的 `tool_finished` 现在记录输出字符数，失败时带固定格式错误码，例如：

- `INVALID_ARGUMENTS`：参数未通过本地 Schema 校验。
- `TOOL_TIMEOUT`：Executor 等待超时。
- `MCP_REMOTE_TOOL_FAILED`：远端返回 `isError`；具体业务原因尚不能仅凭此错误码确定。
- `MCP_UNSUPPORTED_CONTENT`：结果包含当前 Adapter 不支持的内容类型。
- `MCP_RESULT_TOO_LARGE`：文本超出本地 MCP 字符预算。
- `EXECUTION_FAILED`：其他执行异常，内部异常正文仍隐藏。

`run_finished.status: completed` 表示模型正常生成最终答复，即使所有业务查询都失败，也可能出现这一状态。模型声称“地图服务临时故障”不能代替实际错误证据；日志未包含参数或细分错误码时，也不能确认它是否直接传入了地名。

## 自动化测试与真实验证的区别

```powershell
pnpm exec vitest run tests/amap-mcp.test.ts tests/cli.test.ts
pnpm exec vitest run tests/session-tool-reuse.test.ts tests/tool-result-cache.test.ts
pnpm check
```

离线测试使用用户日志中的 15 个真实远端 Schema，并按当前 10 个批准项注册。覆盖 `default` 注解兼容、类型与必填约束保留、不填充参数、具体失败工具定位、配置编码、缺少 Key、四天天气结果、CLI 注册与 Policy 合并、未批准工具隐藏、Schema 不兼容时停止启动、远端错误、非文本内容、预算超限、错误天气数据、凭据脱敏和连接清理。离线回归固定于日志中的日期，不是实时天气，也不会消耗高德调用额度。

`pnpm mcp:amap:check` 才会发起新的真实高德请求，验证当前远端 Schema 和返回值在完整 SilverLife 工具链路中的兼容性。旧版脚本的成功日志已经证明远端连接和直接调用成功；需再运行新版检查确认完整执行链路。
