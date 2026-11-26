# HowToCook 菜谱查询与菜单规划 MCP

## 配置和运行

地址可保存在项目根目录 `.env` 或终端环境变量中，终端变量优先。CLI 和检查脚本统一加载 `.env`，不会把地址或 Token 放进工具说明、Embedding 索引或检查命令的诊断输出，详见 [环境配置](./configuration.md)。

```powershell
# 填写你自己部署的完整 MCP 接口地址，通常以 /mcp 结尾。
$env:HOWTOCOOK_MCP_URL = "https://你的服务域名/mcp"

# 只有你的服务启用了 Bearer Token 认证时才设置：
# $env:HOWTOCOOK_MCP_TOKEN = "你的令牌"

pnpm mcp:howtocook:check
```

本机开发可使用 `http://127.0.0.1:3000/mcp`、`http://localhost:3000/mcp` 或 IPv6 回环地址；远程地址要求 HTTPS。地址按完整 URL 使用，不自动追加路径。当前客户端使用 Streamable HTTP，不使用旧式 `/sse`。`/health` 和 `/info` 是普通 HTTP 检查接口，不能填写成 MCP 连接地址，也不会注册成模型工具。

这些路径与工具参数已对照 [上游入口](https://github.com/worryzyy/HowToCook-mcp/blob/master/src/index.ts) 和 [工具定义](https://github.com/worryzyy/HowToCook-mcp/tree/master/src/tools) 核实。实际服务仍以你部署版本的 `tools/list` 为准，任一批准工具缺失或 Schema 不兼容都会终止初始化。

检查命令无需配置 LLM、Embedding 或高德，也不启动本地 demo MCP。它只建立一个 HowToCook 连接，执行：

1. SDK 自动完成 MCP 初始化，发现远端工具并校验下面 5 个工具的 Schema。
2. 通过真实 Harness、Policy、ToolExecutor 和现有结果预算查询“西红柿炒鸡蛋”详情。该名称已对照上游菜谱目录核实；名称查询是字符串匹配，不保证支持“番茄炒蛋”等别名。
3. 为 2 人查询一次菜品组合。
4. 为 2 人查询一周菜单，传入演示限制 `allergies: ["虾"]`、`avoidItems: ["香菜"]`。
5. 检查详情确实包含食材和步骤、人数推荐有菜品、周计划有 5 个工作日和 2 个周末日及购物清单，然后关闭连接。

该命令会调用 3 次真实工具。输出通过状态、结果元数据、文本长度和失败阶段，不输出远端正文、私有地址、Token 或底层异常栈；失败返回非零退出码。PASS 说明上述格式和调用检查通过，不代表过敏原过滤或营养适宜性已获专业验证。

## 在 CLI 使用

检查通过后，在同一个终端保留现有 LLM、可选 Embedding 和高德配置：

```powershell
pnpm agent
```

只配置 HowToCook 时应显示 `Loaded 6 approved MCP tool(s)`：原有 demo echo 加 5 个菜谱工具；同时配置高德时为 15 个。没有设置或留空 `HOWTOCOOK_MCP_URL` 时不连接 HowToCook。配置后连接或 Schema 校验失败会清理连接并停止启动。

可直接输入：

```text
请用 HowToCook 查询西红柿炒鸡蛋的食材和详细做法。
请用 HowToCook 推荐适合两个人的晚餐菜品。
请用 HowToCook 为两个人规划一周菜单和购物清单，对虾过敏，不吃香菜。
请用 HowToCook 查询素菜分类，再从结果中选一道菜查看做法。
```

配置了 Embedding 时，这 5 个工具自动加入已有索引，由常驻的 `searchTools` 按需加载；未配置时按原有逻辑向模型提供允许使用的工具。无需为每个工具再配置网址。新增接入没有增加 Reranker、工作流步骤或额外的在线模型调用。

## 批准的工具

| 远端名称                             | 作用                     | 参数要点                                                         |
| ------------------------------------ | ------------------------ | ---------------------------------------------------------------- |
| `mcp_howtocook_getAllRecipes`        | 浏览完整目录             | 无必填参数；返回量大，只在明确需要全部目录时使用                 |
| `mcp_howtocook_getRecipesByCategory` | 按分类查询简化菜谱       | `category` 必须属于实际 Schema 的枚举                            |
| `mcp_howtocook_getRecipeById`        | 按名称、关键词或 ID 查询 | 参数名是 `query`；唯一匹配才返回完整详情，也可能返回候选或未找到 |
| `mcp_howtocook_whatToEat`            | 按人数推荐菜品组合       | `peopleCount` 为 1–10 的整数，不接收过敏原或忌口参数             |
| `mcp_howtocook_recommendMeals`       | 一周菜单与购物清单       | `peopleCount`，可选字符串数组 `allergies`、`avoidItems`          |

菜单生成属于只读计算，不会下单、购买食材或保存菜单，所以这 5 个工具登记为 `read`。远端额外提供的其他工具不会自动获得授权。模型调用的是 Manager 生成的本地名称，不能手工猜测哈希后缀；执行始终经过既有 Policy 和 Executor。

MCP Adapter 返回 `{ ok: true, data: { source: "mcp", serverId: "howtocook", toolName, text } }`，其中 `text` 是远端 JSON 文本。外层 `ok` 表示适配调用成功：还要检查内部的 `error`、候选 `possibleMatches` 或实际菜谱内容。`possibleMatches` 和简化菜单不包含完整做法，需要时再查询对应菜名或 ID。

HowToCook 的可信配置显式启用 `compactJsonText`，并将 `maxTextChars` 设为 256,000。Adapter 对最多 512,000 字符的原始文本执行 JSON 格式检查，然后移除字符串外的缩进、换行等格式空白；字段、食材数量、购物清单、字符串内部空白/转义以及数字字面量均保留。这是本地文本处理，不调用模型，也不产生摘要。

HowToCook 使用 [`HOWTOCOOK_CONTENT_LIMITS`](../../src/config/limits.ts) 的完整预算配置，检查命令和启用 HowToCook 的 CLI 共用：

| 层级                              | 上限              |
| --------------------------------- | ----------------- |
| 原始 MCP 文本                     | 512,000 字符      |
| 去除格式空白后的最终 MCP 文本     | 256,000 字符      |
| Executor 序列化结果               | 516,096 字符      |
| Agent Run / Workflow 工具结果累计 | 各 1,048,576 字符 |

Executor 额度按两倍最终文本加 4,096 字符计算，容纳字符串转义与外层包装；CLI 在注册 HowToCook 后，同时给 Agent 和 Workflow 的 Executor/累计结果使用这些额度，避免后续阶段仍按旧额度截断。模型上下文仍按原有 128,000 个估算 Token 独立检查；本地字符预算不修改真实模型服务的上下文限制。

普通文本或无效 JSON 保留原文，再按服务的最终文本额度检查；未配置自定义额度的 MCP 服务继续使用 64,000 字符上限。原始文本超过 512,000 字符时直接拒绝，不尝试解析；有效内容本身过大时仍明确失败。

检查命令只验证全部目录和分类工具的 Schema，不默认读取大目录；日常查询优先详情、人数推荐或分类。上游并未提供分页参数，不能凭空添加 `limit`、`page` 等参数。

本地 `searchRecipes` 和 `recipe-recommendation` Workflow 仍使用演示菜谱。Skill 已区分远端查询与本地演示流程，普通 HowToCook 查询直接走工具链；未配置远端时仍可使用原有演示功能。

## 周菜单失败排查

`adapter and result budget` 是阶段名：只有这一行不能确定具体原因。检查命令现在在每次远端调用后输出 `Result metadata`，包括 `isError`、内容类型、`rawTextChars`、原始/压缩文本和 Executor 上限；成功时的 PASS 显示适配后的文本长度。失败时另显示安全的本地错误码：

| 错误码                    | 含义                                                           |
| ------------------------- | -------------------------------------------------------------- |
| `MCP_REMOTE_TOOL_FAILED`  | 远端返回 `isError: true`，尚不能只凭错误码确定具体业务原因     |
| `MCP_UNSUPPORTED_CONTENT` | 返回了图片等当前文本 Adapter 不支持的内容                      |
| `MCP_RESULT_TOO_LARGE`    | 原始文本超过 512,000 字符，或去除格式空白后仍超过 256,000 字符 |
| `TOOL_RESULT_TRUNCATED`   | 通过 Adapter 后，含包装和转义的 Executor 结果仍超过其预算      |

因此需要同时检查错误码和长度。用户提供的日志中，周菜单原文为 144,587 字符、原始上限为 512,000 字符，但最终文本上限仍是 64,000 字符；`isError: false` 和纯文本类型已排除远端错误与非文本类型，错误发生在去除格式空白后的长度检查。只增加原始文本额度不能解决这个问题。

回归测试使用更大的合成周菜单：270,340 字符原文 → 239,860 字符紧凑 JSON → 279,480 字符 Executor 包装结果，同时超过旧的 MCP、Executor 和 Run 额度，验证完整字段传到下一次模型请求。这些是合成数据测量值，真实服务仍需本机重跑验证。

## 代码与验证

- [`src/mcp/howtocook.ts`](../../src/mcp/howtocook.ts)：环境变量、地址检查和 5 个只读工具的可信说明。
- [`src/mcp/bootstrap.ts`](../../src/mcp/bootstrap.ts)：按环境变量启用连接，统一注册和合并策略；现有 CLI 随后建立搜索索引。
- [`scripts/howtocook-mcp-smoke.ts`](../../scripts/howtocook-mcp-smoke.ts)：真实连接与业务返回检查。
- [`tests/howtocook-mcp.test.ts`](../../tests/howtocook-mcp.test.ts)、[`tests/cli.test.ts`](../../tests/cli.test.ts)：合成 MCP 数据，验证参数、错误/预算、清理，以及 CLI 搜索后下一轮真实 Runtime 调用。

```powershell
pnpm exec vitest run tests/howtocook-mcp.test.ts tests/cli.test.ts
pnpm check
```

自动化测试不访问你的私有服务，不能代替上面的本机检查。H4.4 评测当前仍是原来的高德数据集，本次没有扩展食谱评测案例。
