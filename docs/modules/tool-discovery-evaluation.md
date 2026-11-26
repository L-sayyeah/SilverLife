# H4.4：工具发现与调用评测

## 运行

在项目根目录运行离线评测，不需要 Key，也不访问网络：

```powershell
pnpm eval:tools
```

默认执行 32 个案例 × 3 种策略，生成：

- `evals/tool-discovery/reports/offline-latest.md`：汇总表和逐案例结果。
- `evals/tool-discovery/reports/offline-latest.json`：逐轮参数、工具结果状态、候选/激活集合和用量。

报告目录被 Git 和格式检查忽略；报告可重复生成。需要保留某次实验时使用 `--out` 指定单独目录。

报告记录数据集版本和案例/标签的 SHA-256，便于确认两次实验是否使用相同数据；模型和 Embedding 名称也分别记录。

```powershell
pnpm eval:tools --case "R01,M01"
pnpm eval:tools --strategy embedding --limit 3
pnpm eval:tools --strategy reranked-agentic --case R01 --out evals/tool-discovery/reports/experiment-1
pnpm eval:tools --help
```

PowerShell 中建议给多个案例 ID 加引号，避免逗号被 shell 当作数组语法。脚本同时支持 `--case "W01 R01 M01"` 和逗号、空白混合分隔，兼容被 PowerShell 转成空格列表的参数；未知 ID 仍会报错。

案例验收失败时仍写完整报告，命令返回非零退出码。初始化失败时清理连接并终止，不用 Fake 结果填补 Live 结果。

## 三种对照

| 策略               | 提供给模型的工具                           | 检索与模型成本                                        |
| ------------------ | ------------------------------------------ | ----------------------------------------------------- |
| `all-tools`        | 所有当前 Policy 可调用工具                 | 无检索或 Reranker                                     |
| `embedding`        | 初始 Embedding Top-3，可复用会话已加载工具 | 无主动搜索、无 Reranker                               |
| `reranked-agentic` | `searchTools` 常驻，按请求动态加载         | Embedding 候选 → 既有 `LLMToolReranker` → 加载 Schema |

三组使用相同 Runtime 默认 Prompt、Executor、Policy、调用/结果预算和 Session。每个案例创建独立 Session，多轮案例内部保留工具加载和坐标缓存。每种策略只连接、建立向量索引一次；启动耗时、索引 Embedding 调用和用量单独记录，不计入任务延迟或调用次数。

当前日常 CLI 使用语义检索和主动搜索，仍未装配 Reranker；评测中的第三组专门测量加入 Reranker 后的表现和成本。评测包装器只由独立命令使用，不增加日常 CLI 的模型或 Embedding 调用。

## 数据与验收

[`cases.json`](../../evals/tool-discovery/cases.json) 提供用户输入、场景、参数及适用模式；[`expected.json`](../../evals/tool-discovery/expected.json) 单独保存工具需求、可接受替代工具、依赖顺序和最终回答契约。标签不传给脚本化 Planner 或真实模型。

32 个案例包含：

- 天气、IP、地址解析和关键词 POI 搜索。
- 步行、骑行、驾车、公交；直接给坐标和只给地点两种输入。
- 地点解析 → 路线/周边医院，以及天气 + 路线的组合任务。
- 问候、无需查询、未提供起点/未授权位置时的澄清。
- 本地演示提醒审批被拒、没有对应工具的请求。
- 合成远端错误和超长结果；这两项只在离线模式执行。
- 切换交通方式、重复使用坐标和显式刷新三个多轮场景。

任务成功不能只检查 `completed`。当前规则同时检查：

1. 各轮是否正常完成、最终回复是否满足对应文字契约。
2. 必要工具是否实际产生足够次数的成功业务结果，或指定的预期错误。
3. 是否选择了不相关工具、是否违反无工具场景。
4. 地址解析等依赖是否先于路线调用。
5. 路线坐标是否来自用户输入或先前成功的地点查询，显式坐标/可识别地点是否颠倒；天气城市、IP 参数是否一致。
6. 跨轮是否重复搜索/解析，刷新时是否错误命中旧缓存。

业务校验支持当前目录常见的 JSON 返回：坐标 `location`、天气 `forecasts/lives`、路线 `paths/transits/routes` 等。真实服务格式变化或正确答案使用了不同表达时，规则也可能需要修订。它不代替对终点入口、道路描述、时间和完整答案语义的人工复核。

故障和审批场景的 PASS 表示正确处理失败/拒绝，不表示业务写入或远端查询成功。JSON 保留失败工具的错误码，协议失败前已完成的工具也计入次数；未注册名称保持原样，不按外观猜测成合法 MCP 工具。

## 指标定义

| 指标                          | 当前计算方式                                                               |
| ----------------------------- | -------------------------------------------------------------------------- |
| Recall@3 / @5                 | 对任务各次检索的前 3/5 名取并集，计算必要工具组的覆盖率，再按任务宏平均    |
| Reranker Hit Rate / retention | 在已进入 Reranker 候选的必要工具组中，最终选择集合覆盖的比例               |
| Tool Activation Recall        | 模型请求实际获得的 Schema 是否覆盖必要工具组                               |
| Tool Selection Accuracy       | 模型选择是否全部在允许集合内，并覆盖任务所需工具；包括执行前被拒的请求     |
| Task Success Rate             | 上述规则验收通过的案例比例；可通过逐案例类别区分业务、澄清、故障和安全场景 |
| Tool Call Count               | 实际完成的工具调用，含搜索、失败结果和缓存命中                             |
| Model Call Count              | 分别统计主 Agent 和 Reranker，不能只看 Runtime.modelCalls                  |
| Embedding Calls               | 每次 embed 请求计一次，索引构建单列                                        |
| P50 / P95                     | 每任务全部用户轮次的总耗时，按 nearest-rank 分位数计算                     |
| Discovery Latency             | 任务内检索、重排序等待时间累计                                             |

无相关工具需求、无检索或未启用 Reranker 时，对应指标为 `null` / `N/A`，不会填成 100%。多次搜索取并集可能提高召回率，所以必须同时比较搜索、模型调用成本和延迟。

`RunUsage` 包含主 Agent、Reranker、Embedding 次数和耗时。真实 HTTP 的 `usage.prompt_tokens/completion_tokens` 或 `input_tokens/output_tokens` 优先记录为实际 LLM 用量；Embedding 的输入用量另列。任何相关响应缺少有效用量时，对应总数为 `null` / `unknown`，同时报告完整用量覆盖率。估算输入 Token 单独统计，包含消息与工具 Schema、Reranker 请求，绝不混入实际用量。

每个案例默认总超时 120 秒，可通过 `--timeout-ms` 修改（最多 300 秒）；额外限制主 Agent + Reranker 合计最多 24 次 generate 调用，覆盖整个多轮案例。这是评测侧成本上限，未修改在线共享预算。

## 离线和真实评测

离线使用脚本化 Planner、合成能力向量、合成 Reranker 和业务数据，但经过真实的检索器、重排序器、Runtime、Session、Policy 和 Executor。96 项验收通过只说明这些已知路径接通，**不证明真实模型有 100% 成功率，也不测量真实网络延迟或 Embedding 语义质量**。时延是本机测量值，重复运行会变化。

真实评测显式使用 `--mode live`，先加载项目根目录 `.env`，终端环境变量优先；离线模式不加载，详见 [环境配置](./configuration.md)：

- `LLM_API_KEY`、`LLM_MODEL`、可选 `LLM_BASE_URL`。
- `EMBEDDING_ENDPOINT`、`EMBEDDING_API_KEY`、`EMBEDDING_MODEL`。
- `AMAP_MAPS_API_KEY`。

先跑一个真实天气任务：

```powershell
pnpm eval:tools --mode live --strategy reranked-agentic --case W01
```

然后比较与当前问题相关的案例：

```powershell
pnpm eval:tools --mode live --case "W01,R01,M01" --out evals/tool-discovery/reports/live-smoke
```

不指定案例时，真实模式运行 30 个适用案例 × 3 种策略，离线故障注入案例明确列为 skipped。该命令调用真实付费服务。只批准既有的 9 个高德只读工具；演示提醒统一拒绝审批，没有删除文件等工具。

输出前会对当前三类 Key 脱敏；不输出底层网络异常正文或栈。JSON 包含案例中公开地点及查询参数，便于人工复核。当前没有凭据的运行环境只能验证离线结果和模拟传输接线，不能据此宣布真实高德验收通过。

## 代码组织和验证

| 文件                      | 作用                                          |
| ------------------------- | --------------------------------------------- |
| `src/eval/types.ts`       | 案例、验收标签、RunUsage 和报告类型           |
| `src/eval/dataset.ts`     | JSON 运行时校验及一一对应的案例 ID 检查       |
| `src/eval/runner.ts`      | 按策略和案例串行运行、评分、汇总、清理连接    |
| `src/eval/environment.ts` | 装配真实组件，选择离线或 Live 传输            |
| `src/eval/fixtures.ts`    | 合成工具、向量、Planner，以及显式业务结果检查 |
| `src/eval/usage.ts`       | 评测侧模型/Embedding 用量包装器               |
| `src/eval/metrics.ts`     | 检索、选择、任务契约、参数来源及分位数计算    |
| `src/eval/reporter.ts`    | JSON/Markdown 报告及凭据脱敏                  |

```powershell
pnpm exec vitest run tests/eval-runner.test.ts tests/eval-live.test.ts
pnpm eval:tools
pnpm check
```

测试除正例外，还修改标签制造错误、拒绝只有 completed 的假成功、检查错误坐标和依赖顺序、缺失用量、协议失败后的部分计数、连接清理，以及 Live 传输的模拟接线。没有新增在线模型、工具能力或工作流。
