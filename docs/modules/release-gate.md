# H5.5：System Observability & Release Gate

## 一条命令验收

在项目根目录执行：

```powershell
pnpm release:check
```

该命令先实际执行 `pnpm check`，再重新运行 H5.1～H5.5 的全部确定性案例。不会加载 `.env`，不连接真实模型、Embedding 或外部 MCP；通用测试中的 MCP SDK 测试只连接本机 Fake HTTP 服务。

| 阶段 | 案例 | 内容                                        |
| ---- | ---: | ------------------------------------------- |
| H5.1 |   24 | Agent 循环、取消、期限、预算和消息协议      |
| H5.2 |   40 | 参数、审批、未知写入防重与 MCP 故障         |
| H5.3 |   31 | Checkpoint、CAS、提交确认和会话隔离         |
| H5.4 |   31 | 摘要、Skill、工具/MCP 结果及检索注入        |
| H5.5 |   12 | Trace 关联、元数据筛选、队列上限与 I/O 故障 |
| 合计 |  138 | 全部必须通过，不按平均成功率放行            |

每次运行创建独立的 `evals/release/reports/<UTC时间>-<UUID>/`，命令最后显示完整路径：

```text
release.json          # 本次检查的最终判定及完整源码摘要清单
release.md            # 人工可读汇总
quality.log           # pnpm check 的输出
H5.1/offline-latest.json / .md
H5.2/offline-latest.json / .md
H5.3/offline-latest.json / .md
H5.4/offline-latest.json / .md
H5.5/offline-latest.json / .md
```

JSON 是最终状态，必须是 `PASS`，命令退出码也必须是 0。开始时保存 `RUNNING`，每个阶段结束后更新；中途退出不能视为批准。先写 Markdown，再写最终 JSON，避免 Markdown 写失败后留下新的 PASS JSON。报告写入失败时命令非零退出。

可自定义输出目录，不能筛选发布案例或跳过质量检查：

```powershell
pnpm release:check --out evals/release/reports/experiment-1
pnpm release:check --help
```

不要将输出目录放到 `src`、`scripts`、`tests` 等被计算摘要的输入目录内，否则生成报告本身会使输入变化，门禁按失败处理。历史 PASS 报告不作为新一轮的证据。

## 放行规则

以下任一情况都会得到 FAIL 或非零退出码：

1. `pnpm check` 失败、启动异常、日志保存失败或超时。
2. 任一必需阶段缺失、崩溃或不能写出证据文件。
3. 某阶段只运行部分案例、存在重复/未知 ID，或跳过案例。
4. 阶段身份、离线模式、策略或数据集 SHA-256 不匹配。
5. 案例失败、没有不变量证据、实际值和预期值不符；不能只修改 `passed` 字段放行。
6. 检查前后的受控输入 SHA-256 不一致或最终摘要读取失败。

输入摘要包含 `src/scripts/tests`，以及已有的 docs、skills、data、CI、package/lockfile、TypeScript/ESLint、架构说明等规则文件。包含路径与逐文件 SHA-256，拒绝输入目录中的符号链接；不读取 `.env`、日志、dist 或历史评测报告。摘要对应本次实际文件字节，不依赖 Git 仓库是否存在；它不是对恶意本地代码的远程证明或加密签名。

质量检查通过当前 pnpm 的 Node 入口启动，不拼接 `cmd` 字符串；默认最长等待 7 分钟，质量日志最多保存 8 MiB，超出也不能通过。超时停止等待并请求结束子进程，不宣称已强制清理所有不配合的后代进程。测试中注入质量检查回执避免递归运行整个测试套件，真正的 CLI 始终执行实际 `pnpm check`。

## Trace 改进

### 1. 元数据白名单与密钥处理

[`metadata.ts`](../../src/observability/metadata.ts) 在日志落盘前筛选已知事件类型与元数据字段。用户输入、正文、工具参数、messages、任意未知字段不序列化；不调用事件的 getter 或 `toJSON`。允许的计数必须是非负安全整数。

标识符只保留有界的标识符形式；异常文本或包含已知配置密钥的值转换为稳定摘要，以便关联而不保存原文。默认识别 LLM/Embedding/高德 Key、HowToCook/USDA Token 及私有 MCP URL。评测报告和质量日志也使用这组已知值脱敏。

这是字段最小化和已知密钥处理，不是通用敏感信息识别：调用方仍不能把个人信息当作合法标识符。不要把敏感内容放进事件类型、工具名或状态码。新增事件/字段时须同步更新白名单和测试。

### 2. 有界异步队列

FileTraceLogger 默认单条事件最多 16 KiB，排队事件合计最多 1 MiB；按 UTF-8 字节计算。超过上限的事件拒绝入队，`snapshot()` 的 `droppedEvents` 可见，错误回调只通知一次。队列恢复后可以继续写入，正常关闭排空已接受的事件。

写入或关闭失败标记 `failed`，不把存储错误抛回业务链路，不重试工具或重新运行任务。CLI 沿用固定诊断提示并设置非零退出码。关闭仍可被重复调用；原生文件系统永久挂起时仍可能影响排空等待，当前没有文件轮转、独立采集服务或崩溃持久队列。

### 3. 任务关联

[`session-trace.ts`](../../src/observability/session-trace.ts) 每个 Session 单独创建关联器，依据 `session_agent_started` 绑定父 Agent 的 taskId/runId，再由 Host 覆盖 Agent 事件里的关联字段。其他会话或尚未绑定父任务的 Agent 事件被拒绝。

Workflow 保留自身 runId、parentRunId、revision、stepId；审批事件嵌套在 `workflow_policy` 内。正常集成案例检查同一 session/task 下的父 Agent、子 Workflow、工具、审批、LLM 节点及 Checkpoint。每个写入器增加 `loggerId` 和从 1 开始的 `sequence`，重开同一文件会有新的 loggerId；不同写入器之间不承诺全局顺序。

## H5.5 故障矩阵

单独运行：

```powershell
pnpm eval:observability
pnpm eval:observability --case "OB01,OB04,OB05"
pnpm exec vitest run tests/observability.test.ts tests/release-gate.test.ts tests/trace.test.ts
```

| ID   | 主要验收                                                        |
| ---- | --------------------------------------------------------------- |
| OB01 | 真正的 Session→Agent→Workflow→LLM/工具→审批→Checkpoint 身份完整 |
| OB02 | 参数、正文、未知字段和已知密钥不落盘                            |
| OB03 | 观察回调抛错不影响业务结果、不重复工具                          |
| OB04 | 存储写入失败一次告警，失败状态可见，业务不重试                  |
| OB05 | 单条事件与挂起队列均有字节上限，超额计数、恢复排空              |
| OB06 | getter/toJSON 不执行；非法事件拒绝后仍能继续记录                |
| OB07 | 快照、顺序、关闭排空及重复 close                                |
| OB08 | 文件追加与不同 Logger 身份                                      |
| OB09 | 初始化错误固定且不含私有路径正文                                |
| OB10 | 关联字段防覆盖、拒绝其他 Session                                |
| OB11 | 预算终止如实记录，没有伪造工具成功                              |
| OB12 | 取消和迟到模型返回不会产生迟到工具执行                          |

另有门禁反例测试：部分案例、重复 ID、跳过、错误数据集、伪造通过、缺少证据、缺失阶段、质量失败、执行中改代码、报告不能写入、命令超时，以及禁止部分发布选项。回归也包括文件关闭失败。

## CI 与工程验收范围

`.github/workflows/ci.yml` 的 `check` job 已改为运行 `pnpm release:check`，成功或失败后尝试上传本次报告，保留 14 天。本地开发仍可使用 `pnpm check`；需要阻止合并时，仓库管理员还需把 `check` job 设为分支保护的必需检查。

门禁 scope 为 `offline-engineering`。现有菜谱测试的 1 个 TODO 仍是明确的业务占位项，门禁不把它描述为已完成。通过表示上述工程检查和确定性故障契约满足，不表示真实模型质量、第三方服务可用性、业务认证、持久幂等、分布式恢复或生产部署已经验收。此命令不会发布或部署应用。

## 文件入口

- [`trace.ts`](../../src/observability/trace.ts)、[`metadata.ts`](../../src/observability/metadata.ts)、[`session-trace.ts`](../../src/observability/session-trace.ts)：日志筛选、队列、失败与关联。
- [`observability.ts`](../../src/eval/observability.ts)、[`eval-observability.ts`](../../scripts/eval-observability.ts)：12 项可观测性矩阵。
- [`release.ts`](../../src/eval/release.ts)、[`check-release.ts`](../../scripts/check-release.ts)：全量门禁、输入摘要、回执与报告。
- [`observability.test.ts`](../../tests/observability.test.ts)、[`release-gate.test.ts`](../../tests/release-gate.test.ts)、[`trace.test.ts`](../../tests/trace.test.ts)：矩阵、反例、边界和真实文件测试。
