# USDA 食材营养查询与比较 MCP

## 启用与运行

项目使用现有 Streamable HTTP 客户端连接 [USDA MCP 公共实例](https://github.com/cyanheads/usda-mcp-server#public-hosted-instance)。这是第三方维护的 MCP 服务，数据来自 USDA FoodData Central。

在项目根目录、当前 PowerShell 终端中设置：

```powershell
$env:USDA_MCP_URL = "https://your-usda-mcp.example/mcp"
pnpm mcp:usda:check

# 保留你已有的 LLM 和可选 Embedding 环境变量
pnpm agent
```

公共实例已于 2026-10-20 在无 Bearer Token 的情况下完成真实调用验证，无需在 SilverLife 中配置 USDA 数据 API Key。自建服务所需的 `USDA_FDC_API_KEY` 配置在 MCP 服务端；若自建 MCP 另行要求 Bearer 认证，客户端可设置 `USDA_MCP_TOKEN`。该 Token 只由客户端读取，不进入工具说明或 Embedding 索引。

不设置或留空 `USDA_MCP_URL` 时不连接该服务；CLI 和检查脚本自动加载根目录 `.env`，终端变量优先，不读取通用客户端的 `mcpServers` JSON。完整 URL 从可信配置提供，远程地址须为 HTTPS，本机回环可为 HTTP。配置后若连接、工具缺失或 Schema 校验失败，沿用既有初始化失败行为。详见 [环境配置](./configuration.md)。

仅启用 USDA 时，CLI 显示 `Loaded 4 approved MCP tool(s)`：原有 demo echo 加 3 个 USDA 工具。可与高德、HowToCook 同时启用。

## 工具取舍

上游提供 5 个工具，本地只批准以下 3 个。职责与参数已对照 [上游工具定义](https://github.com/cyanheads/usda-mcp-server/tree/main/src/mcp-server/tools/definitions) 和真实服务的 `tools/list` 核实。

| 远端工具              | 本地接入 | 用途                                                          |
| --------------------- | -------- | ------------------------------------------------------------- |
| `usda_search_foods`   | 是       | 以食材名、生熟状态或 UPC 搜索，返回 FDC ID 和每 100g 营养预览 |
| `usda_get_food`       | 是       | 根据一个 FDC ID 查询完整或指定营养素，可按克重换算            |
| `usda_compare_foods`  | 是       | 根据 2～5 个 FDC ID 直接返回共同重量下的营养比较表            |
| `usda_get_foods`      | 否       | 批量查询 2～20 个食材详情；当前查询和比较需求已有覆盖         |
| `usda_list_nutrients` | 否       | 约 150 种营养素的静态 ID 字典；当前工具说明列出常用 ID        |

3 个工具均登记为 `read`，由 Harness 注册并自动生成 Policy 规则。连接地址和远端描述不会写入模型工具说明。启用 Embedding 时，工具进入现有动态搜索目录，由 `searchTools` 激活；未配置 Embedding 时沿用 CLI 原来的全量暴露方式。运行时调用的名称是 Manager 生成的本地名称，不应手工猜测哈希后缀。

## 调用方式与预算

- 搜索：`query` 优先用英文并保留生熟状态，如 `banana raw`、`egg whole cooked`。`pageSize` 建议 1～3，最多 50；搜索结果可能包含无关食品，需按完整名称核对。
- 单品：`fdcId` 来自搜索结果。默认每 100g；传 `quantity` 时同时传 `unit`，优先显式使用 `g`，例如 `quantity: 200, unit: "g"`。`serving` 依赖远端定义的份量，不应替代已知克重。
- 比较：`fdcIds` 传 2～5 个实际搜索 ID，默认每 100g、12 种常见营养素；可以直接比较，无需先对每个食材调用详情。为减少输出，`nutrients` 可只选择用户关心的指标。
- 常用营养素 ID：蛋白质 `1003`、脂肪 `1004`、碳水 `1005`、热量 `1008`、膳食纤维 `1079`、钙 `1087`、铁 `1089`、钾 `1092`、钠 `1093`、维生素 C `1162`。未登记的 ID 不应凭空编造；不传 `nutrients` 可读取默认结果中的 ID。

推荐输入：

> 请用 USDA 比较生香蕉和生苹果每 100 克的热量、蛋白质和膳食纤维，标明匹配的食品名称、FDC ID 和单位，缺失数据请说明。

结果仍经 `ToolExecutor` 的 Policy、参数校验、超时和预算控制。Adapter 返回 `{ source: "mcp", serverId: "usda", toolName, text }`，其中 `text` 是 Markdown 文本，不应按 JSON 解析。它保留了 FDC ID、来源类型、比较重量、营养单位与缺失信息；多段文本按原有 Adapter 规则连接。

本次未扩大预算或增加 Workflow、重排模型和额外模型调用。USDA 使用默认 MCP 文本上限 64,000 字符、Executor 序列化结果 128,000 字符及 Run 累计 256,000 字符；若同时启用 HowToCook，CLI 的 Executor/Run 使用已有 HowToCook 额度，USDA 自身的 MCP 文本上限仍为 64,000。上下文还有独立限制。搜索少量候选、按需筛选营养素有助于控制返回量。

## Schema 兼容与验证

真实服务返回 draft 2020-12 Schema，并以 `exclusiveMinimum: 0` 约束正份量。本地转换器支持已知 draft-07、2020-12 声明下的受限公共子集，新增数值型 `exclusiveMinimum` / `exclusiveMaximum` 的验证和保留；未知方言与其他不支持的关键字继续拒绝。默认值仍由远端处理，本地不自动填充。

`pnpm mcp:usda:check` 无需 LLM、Embedding 或其他 MCP 配置，只连接 USDA，发现全部工具并校验批准的 3 个 Schema，随后通过真实 Harness、Policy 和 Executor 执行 4 次调用：

1. 分别搜索 `banana raw`、`apple raw`，每次 1 个候选，提取实际返回的 FDC ID。
2. 按搜索 ID 查询第一个食材 200g 的蛋白质和热量。
3. 使用两个搜索 ID，按 100g 比较蛋白质和热量。
4. 检查文本中的 ID、来源、重量、营养行、单位和数值，输出 PASS 后关闭连接；任一失败返回非零退出码。

重量校验按数值和单位判断，例如 `200g`、`200.0g`、`200.00g` 等价，不因上游改变小数显示精度而失败。请求重量、克重换算或单位不一致仍拒绝；营养数值、食品 ID 和来源检查继续生效。

2026-10-20 已实际通过：发现 5 个工具、批准 3 个 Schema、两次搜索、单品详情和比较表。检查命令不输出自定义 URL、Token 或远端完整正文。该结果证明当前连接和所选返回格式可用，不是对全部食品、营养数值或真实 LLM 选工具成功率的评测。

```powershell
pnpm exec vitest run tests/usda-mcp.test.ts tests/mcp-manager.test.ts tests/cli.test.ts
pnpm check
```

自动化测试使用合成数据和脚本 Provider，覆盖三个工具的 CLI 搜索与动态加载、Schema 边界、Policy 拒绝、未批准工具不注册，以及检查命令对缺失数据、错误份量、远端错误和预算超限的处理。营养比较需保留食品生熟状态、数据库来源和重量口径；`—` 或缺失不是零，数据库食材也不能直接当作某道菜的实际营养测量值。

## 主要文件

- [`src/mcp/usda.ts`](../../src/mcp/usda.ts)：可信地址配置与 3 个工具的白名单、用途说明。
- [`src/mcp/bootstrap.ts`](../../src/mcp/bootstrap.ts)：按环境变量启用，复用注册、Policy 与搜索流程。
- [`src/mcp/schema.ts`](../../src/mcp/schema.ts)：受限 Schema 转换与数值边界。
- [`scripts/usda-mcp-smoke.ts`](../../scripts/usda-mcp-smoke.ts)：独立真实调用检查。
- [`tests/usda-mcp.test.ts`](../../tests/usda-mcp.test.ts)、[`tests/helpers/usda-fixture.ts`](../../tests/helpers/usda-fixture.ts)、[`tests/cli.test.ts`](../../tests/cli.test.ts)：合成数据回归测试。
