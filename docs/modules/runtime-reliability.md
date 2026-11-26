# H5.1：Agent Runtime Reliability

## 运行和验收

本阶段验证 Agent Loop、取消、超时、预算、ToolCall 协议和中断后的会话继续。验收依据是实际模型请求数、业务执行数、停止原因、消息配对及迟到结果的影响，不能仅以 `completed` 或回答文本判断成功。

```powershell
# 全量故障矩阵，无需 API Key，不访问网络
pnpm eval:runtime

# PowerShell 使用引号，可用逗号或空白分隔
pnpm eval:runtime --case "RT07,RT11,RT16"

# 保留单次报告
pnpm eval:runtime --out evals/runtime-reliability/reports/experiment-1

pnpm exec vitest run tests/runtime-reliability.test.ts
pnpm check
```

默认生成以下报告，目录已加入 Git 和格式检查忽略规则：

- `evals/runtime-reliability/reports/offline-latest.json`：案例状态、计数、逐项 `expected` / `actual` / `passed` 证据。
- `evals/runtime-reliability/reports/offline-latest.md`：H5.1 专用故障表和验收证据，不展示不适用的工具召回率。

所有选定案例及其不变量必须通过，任一失败返回非零退出码。筛选只代表该子集通过，完整验收使用不带 `--case` 的命令。未知 ID 直接失败，不悄悄缩小范围。报告包含案例集 SHA-256 和固定夹具版本；复现还需同一份代码和依赖版本，哈希不是运行代码快照。

## 复用 H4.4

复用 [`runEvaluation`](../../src/eval/runner.ts) 的案例选择、串行执行、生命周期清理、用量记录和汇总，以及 [`writeEvalReport`](../../src/eval/reporter.ts) 的 JSON/Markdown 落盘。

Runner 新增可选 `judge` 和报告元数据入口。H5.1 使用 `runtime-fault` 案例和不变量评分；H4.4 默认评分、数据集和三种检索策略沿用原有流程。H5.1 虽沿用内部的 `all-tools` 策略标识，但不进行检索策略对照；Provider 为 `scripted-fault-provider-v1`，Embedding 为 `none`。

故障夹具只用于独立评测和测试，日常 CLI 不装配它们。实际 Runtime、Executor、Policy 和 Session 不被替换，替换的是模型/工具返回、摘要器和检索器等依赖。`deferred` Promise 屏障控制挂起、取消和迟到完成；短定时器只触发超时，不以毫秒耗时作为通过标准。另有 fake timer 测试检查期限边界和计时器清理。

## 故障矩阵

| ID   | 注入故障                       | 主要验收                                                           |
| ---- | ------------------------------ | ------------------------------------------------------------------ |
| RT01 | 模型持续返回工具请求           | 达到模型预算后停止，最后一次请求不再执行工具                       |
| RT02 | 单批工具数超预算               | 整批在执行前拒绝，业务执行数为 0                                   |
| RT03 | 跨轮累计工具超预算             | 已执行次数保持上限，不执行下一批                                   |
| RT04 | 结果预算不足以容纳整批最小结果 | 整批执行前停止，无半批消息                                         |
| RT05 | 两个工具返回超长文本           | 结果为有效 JSON、ID 配对完整、累计字符不越界                       |
| RT06 | 工具文本使上下文超预算         | 显式省略结果后继续，各次模型请求通过上下文与协议检查               |
| RT07 | Provider 挂起且忽略取消        | Runtime 抛出 `ModelTimeoutError`；迟到 ToolCall 不执行、不自动重试 |
| RT08 | 等待模型时取消                 | 返回 `cancelled`；迟到 ToolCall 不执行、不追加终止后的 Trace       |
| RT09 | 执行工具批次时取消             | 不启动剩余工具，迟到完成不改变已返回结果                           |
| RT10 | 工具挂起后迟到成功             | 保留 `TOOL_TIMEOUT`，不自动重试、不改写结果                        |
| RT11 | 跨模型轮次复用 ToolCall ID     | 第二次业务执行前报协议错误                                         |
| RT12 | 返回空 ToolCall 批次           | 协议失败，不执行工具                                               |
| RT13 | 同批包含可见及未暴露工具       | 整批执行前拒绝，不能先执行合法部分                                 |
| RT14 | 参数为非法 JSON                | 返回 `INVALID_JSON`，业务函数不执行，模型可处理错误                |
| RT15 | 历史存在未配对 ToolCall        | 模型请求前报上下文错误                                             |
| RT16 | 已有成功历史，中途取消新一轮   | 下一轮保留已提交历史，排除取消轮次，不自动重放工具                 |
| RT17 | 一轮工具执行后遇到协议失败     | Session 可继续，失败轮次不提交到模型历史                           |
| RT18 | 同批 ToolCall ID 重复          | 整批执行前拒绝                                                     |
| RT19 | 当前输入自身超过上下文预算     | 不发送模型请求，不执行工具                                         |
| RT20 | 会话内一轮因预算停止           | 下一轮可继续，未完成消息不进入模型历史                             |
| RT21 | 历史摘要器永不返回             | 摘要超时后降级到普通裁剪，迟到摘要不提交                           |
| RT22 | 等待摘要时取消                 | 不调用主模型，迟到摘要不提交                                       |
| RT23 | 检索器挂起                     | 返回 `TOOL_DISCOVERY_FAILED`，迟到结果不激活工具                   |
| RT24 | 连续调用工具搜索               | 达到搜索预算后返回 `TOOL_SEARCH_LIMIT`，不再调用检索器             |

每次到达 Provider 的请求还检查消息协议与上下文预算，每个 Run 只允许一个终止事件。评分反例加入错误执行次数证据，验证即使状态为 `completed` 也会 FAIL；无证据同样不能通过。

## 本阶段修复

### Runtime 控制模型和摘要等待期限

[`AgentRuntimeOptions.modelTimeoutMs`](../../src/agent/runtime.ts) 默认 `60_000`，有效范围为 1～300,000 的整数。每个主模型请求和启动时的一次摘要阶段各自使用该上限，它不是整个 Run 的总时限。工具和搜索使用原有独立超时，模型和工具次数仍受原有预算限制。

Runtime 合并超时与调用方取消信号，传给 Provider / 摘要器，同时用 `raceWithAbort` 限制等待；完成、失败和取消后均清理计时器。用户取消优先于超时分类。主模型超时以 `ModelTimeoutError` 进入 `run_failed(stage: "model")`；Session 返回失败并允许后续输入。摘要超时产生 `compaction_failed`，随后尝试 ContextBuilder 裁剪；最新上下文仍无法容纳时明确失败。

### 跨轮 ToolCall ID 提前校验

Runtime 为每次 Run 保存已接收的 ID，整批检查空 ID、批内重复和跨模型轮次重复。此前跨轮重复可能在第二次业务执行之后才被 ContextBuilder 发现，现在提前拒绝。检查范围与一轮用户输入对应，后续独立用户轮次可使用各自的 ID。

## 消息恢复与执行边界

`AgentRunResult.messages` 在取消时可能包含未配齐结果的诊断消息，不能直接当作完整历史重新发送。[`SilverLifeSession`](../../src/app/session.ts) 只提交 `completed` 的模型历史、上下文状态和已加载工具；取消、协议失败、超时或预算停止不提交半成品，下一次输入使用上一次成功提交的历史。RT16、RT17、RT20 验证这条链路。

取消和超时表示停止等待并阻止后续编排，不能强制杀死忽略信号的 JavaScript 函数，也不能撤销已经发生的远端写入。本阶段不自动重试或重放业务调用；后续 [H5.2](./tool-policy-safety.md) 已加入会话内未知写入防重与参数隔离，远端幂等及持久核查仍由业务服务保障。没有新增进程隔离。

## 后续阶段

| 阶段                               | 当前边界                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------ |
| H5.1 Runtime Reliability           | 本文实现与验收范围                                                       |
| H5.2 Tool & Policy Safety          | 已补齐执行前拒绝、参数/会话隔离、未知写入防重与 MCP 故障矩阵，见专项说明 |
| H5.3 Workflow & Memory Reliability | 后续补齐 Checkpoint 提交故障、并发恢复与存储边界                         |
| H5.4 Context & Prompt Injection    | 后续扩充注入矩阵；确定性测试不等于真实模型永不受诱导                     |
| H5.5 Observability & Release Gate  | 后续整合 Trace、完整故障矩阵与发布准入；H5.1 通过不代表生产就绪          |

## 代码入口

- [`src/agent/runtime.ts`](../../src/agent/runtime.ts)：模型/摘要期限与执行前协议校验。
- [`src/eval/runtime-reliability.ts`](../../src/eval/runtime-reliability.ts)：案例、故障装配与不变量证据。
- [`src/eval/runner.ts`](../../src/eval/runner.ts)、[`src/eval/types.ts`](../../src/eval/types.ts)、[`src/eval/reporter.ts`](../../src/eval/reporter.ts)：共用执行与报告机制。
- [`scripts/eval-runtime-reliability.ts`](../../scripts/eval-runtime-reliability.ts)：独立命令与失败退出码。
- [`tests/runtime-reliability.test.ts`](../../tests/runtime-reliability.test.ts)：故障矩阵、评分反例、报告、命令失败和期限边界。

所有数据均为合成夹具，不验证真实模型质量、服务延迟或业务答案准确率。
