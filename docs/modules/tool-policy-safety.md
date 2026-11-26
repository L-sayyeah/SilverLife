# H5.2：Tool & Policy Safety

## 运行与验收

```powershell
# 40 项确定性故障，无需 API Key，不连接外部服务
pnpm eval:safety

# PowerShell 的多个 ID 使用引号，兼容逗号和空白分隔
pnpm eval:safety --case "TP15,TP24,MC07"
pnpm eval:safety --out evals/tool-policy-safety/reports/experiment-1

pnpm exec vitest run tests/tool-policy-safety.test.ts tests/mcp-client-safety.test.ts
pnpm check
```

报告写入已忽略的 `evals/tool-policy-safety/reports/offline-latest.json` 和 `offline-latest.md`，保留每个不变量的预期、实际值和判定。复用 H4.4/H5.1 的 `runEvaluation`、案例选择、清理、报告和失败退出码，使用独立的 `tool-policy-safety` 评分及标题。任一不变量失败、缺少证据、初始化错误或未知案例 ID 都不能通过；筛选案例只验收所选子集。

独立命令使用真实 Executor、Policy、Runtime、Session、Workflow 和 MCP Harness，仅替换业务实现和 MCP Peer。Vitest 还使用真实官方 SDK 与本地 HTTP 服务，模拟写请求已经到达服务端后返回 500 或断开连接，检查真实传输没有重发。测试副作用仅为内存计数器，无真实用户数据或外部写入。

## 实现内容

### 1. 参数与审批在副作用前完成

[`ToolExecutor`](../../src/tools/executor.ts) 对所有 `RegisteredTool` 统一编译并验证当前 Schema，不能依赖某个工具是否使用 `defineTool`。校验失败或 Schema 无法编译时，在调用 `invoke` 之前返回错误；非法写参数不会先询问审批。原有未登记、禁用、缺少审批、拒绝、超时及取消路径继续默认拒绝。

Executor 在入口复制并冻结 ToolCall，将审批请求冻结，并把业务参数的独立副本交给实现。审批等待期间调用方修改原对象，不能改变这次的名称、参数和结果 ID；业务实现修改参数副本也不会污染原来的只读缓存键。审批只接受布尔值 `true`，模型参数 `approved: true` 不具有授权作用。

### 2. 写操作结果不确定时防止重复执行

新增 [`ToolWriteGuard`](../../src/tools/write-guard.ts)，按本地工具名和排序后的参数 JSON 计算 SHA-256。它只在进程内保存摘要、调用令牌及 `pending` / `unknown` 状态，不保存原始参数。

| 时点或结果                                            | 防重状态                                       |
| ----------------------------------------------------- | ---------------------------------------------- |
| 参数合法、准备审批                                    | 预约 `pending`，并发相同请求不能进入第二次审批 |
| 执行前拒绝、审批超时或取消                            | 释放预约，该次业务未启动                       |
| 完整成功结果已经生成且未被预算截断                    | 释放预约，后续独立请求仍须重新审批             |
| 已进入 invoke，随后超时、取消、抛错或结果无法可靠返回 | 保留 `unknown`，同工具及相同参数禁止再次执行   |

写操作执行后的错误结果带 `executionStatus: "unknown"` 和 `retryable: false`；取消仍抛出 `RunCancelledError`，通过 `tool_write_state` 审计事件保留未知状态。结果过长或序列化失败时也保留不可重试标记，避免把“没有拿到成功结果”当成“写入没有发生”。主 Agent Prompt 同时要求未确认写入不得自动重试或声称成功，执行层防护不依赖模型遵守该提示。

重复尝试在再次审批和 invoke 之前返回：

| 错误码                       | 含义                                   |
| ---------------------------- | -------------------------------------- |
| `TOOL_WRITE_IN_PROGRESS`     | 相同写请求仍在审批或执行               |
| `TOOL_WRITE_OUTCOME_UNKNOWN` | 先前写请求结果尚未核实                 |
| `TOOL_WRITE_GUARD_FULL`      | 防重记录容量已满，不能安全接受更多写入 |

这些被拦截的新尝试标记 `executionStatus: "not_started"`、`retryable: false`。默认容量 256，不驱逐未知写入。可信应用完成实际业务状态核查后，才可调用 `guard.reconcile(toolName, args)` 解除未知记录；该方法不注册为模型工具，没有新增 CLI 解除命令，仍在执行中的预约不能用它解除。解除后再次写入仍须审批。

### 3. 会话与执行参数隔离

相同 MemoryStore 对象和 sessionId 共享 Guard，通过 `AgentRunOptions` 和 `WorkflowExecutionOptions` 传到 Executor。相同会话的 Agent、后续用户轮次和 Workflow 共用记录，不能通过换 ToolCall ID、改变 JSON 键顺序、切换执行器或 `/reset` 自动绕过；不同会话隔离。直接使用 Executor 时，默认 Guard 属于该 Executor，也可以由可信调用方显式传入共享 Guard。

这种隔离覆盖参数、审批快照、会话状态和结果提交。当前 Native Tool 仍是受信任应用代码，并未引入操作系统沙箱或强制终止任意 JavaScript 的能力。MCP stdio 继续使用 SDK 的外部进程传输，HTTP 服务继续由远端管理；停止等待不代表已经撤销远端副作用。

### 4. MCP 故障与生命周期

- Adapter 为传输异常返回固定的 `MCP_CALL_FAILED`，不透传底层地址、凭据或异常正文；写调用仍按未知状态处理，不重新连接后自动重发。
- 非法结构返回 `MCP_INVALID_RESULT`，空内容数组返回 `MCP_EMPTY_RESULT`；`isError`、非文本内容和超预算仍分别明确拒绝。此处空结果表示当前文本 Adapter 无可用内容，不表示 MCP 协议禁止所有无正文工具。
- Manager 关闭时先使生命周期信号中止，挂起调用不再交付结果，迟到成功也不提交。连接或发现期间关闭，不会提交迟到目录。
- Manager 对每个 Peer 的关闭等待默认最多 3 秒（可信构造选项可设为 1～30,000ms）；HTTP Client 终止会话等待最多 2 秒，随后继续关闭本地 Client。清理失败不会使初始化或退出永久等待；超时不证明不配合的底层进程已经退出。

## 故障矩阵

| ID   | 故障与验收                                                               |
| ---- | ------------------------------------------------------------------------ |
| TP01 | 未登记策略，审批和业务执行数均为 0                                       |
| TP02 | 禁用工具在审批前拒绝                                                     |
| TP03 | 未注册工具不执行                                                         |
| TP04 | 自定义 RegisteredTool 的非法读参数也在 invoke 前拒绝                     |
| TP05 | 非法写参数在审批前拒绝                                                   |
| TP06 | 用户拒绝后不执行                                                         |
| TP07 | 缺少审批服务时拒绝                                                       |
| TP08 | 审批异常时拒绝，不透传正文                                               |
| TP09 | 非布尔 true 不算批准                                                     |
| TP10 | 取消后迟到批准无效                                                       |
| TP11 | 审批超时后迟到批准无效                                                   |
| TP12 | 审批期间修改原 ToolCall，执行值、名称和关联 ID 仍是原快照                |
| TP13 | 业务修改参数副本不污染缓存键                                             |
| TP14 | 相同参数并发写只进入一次审批和执行                                       |
| TP15 | 写超时后换 ID 或改变键顺序不能重试                                       |
| TP16 | 写入后抛错，未知状态阻止再次执行                                         |
| TP17 | 写入中取消，迟到成功不自动解锁                                           |
| TP18 | 写结果无法序列化，未知状态阻止重试                                       |
| TP19 | 写结果截断，保留未知及不可重试标记                                       |
| TP20 | 确认成功后的新调用仍独立审批，不缓存写结果                               |
| TP21 | 执行前拒绝释放预约，后续独立批准可执行                                   |
| TP22 | Guard 满时不驱逐未知记录，可信核查后才能解除                             |
| TP23 | Session 跨轮和 reset 保留未知记录，其他 Session 不受污染                 |
| TP24 | Session 从 Agent 交接真实 Workflow 后，另一 Executor 仍受相同 Guard 约束 |
| TP25 | 模型参数 approved=true 不能授权                                          |
| TP26 | 审批刚通过即取消，业务执行数仍为 0                                       |
| MC01 | 一台服务连接失败，不半注册并清理成功连接                                 |
| MC02 | 批准工具缺失，发现失败且关闭连接                                         |
| MC03 | 不支持的 Schema 在执行前拒绝                                             |
| MC04 | 远端重名工具不进入目录                                                   |
| MC05 | 远端额外工具不注册，readOnlyHint 不能覆盖本地 write 策略                 |
| MC06 | isError 不是成功，未知写入不重发                                         |
| MC07 | 写请求到达后断连，未知状态、不泄露错误、不重发                           |
| MC08 | 非文本内容明确拒绝                                                       |
| MC09 | 畸形结果明确拒绝                                                         |
| MC10 | 空内容明确拒绝                                                           |
| MC11 | 超大结果明确拒绝                                                         |
| MC12 | 关闭挂起连接，中止等待、丢弃迟到结果、不重新连接                         |
| MC13 | 发现期间关闭，迟到目录不提交、连接关闭一次                               |
| MC14 | 对端关闭挂起，Manager 在期限后停止等待且不重新执行                       |

评分反例使用错误的副作用计数，即使它被错误标为 `passed: true`，验收器仍按实际值和预期值判为失败。报告 PASS 表示这些本地路径满足约束，不是对真实模型、第三方服务或所有攻击方式的全面保证。

## 限制与后续

Guard 不是远端幂等键，也不是持久执行账本：确认成功后允许用户再次明确发起；参数语义相同但 JSON 不同的操作不保证合并；进程重启或使用不同 Store 对象不保留旧未知记录。同进程同 Store/sessionId 重建 Session 会保留共享 Guard。生产写服务仍需要认证、业务幂等、可查询操作状态及持久化对账，不能据此宣称 exactly-once。

Checkpoint、CAS、恢复竞争和存储提交边界见 [H5.3 可靠性说明](./workflow-memory-reliability.md)；H5.4/H5.5 的注入矩阵和综合发布准入仍属于后续阶段。

## 文件入口

- [`src/tools/executor.ts`](../../src/tools/executor.ts)、[`src/tools/write-guard.ts`](../../src/tools/write-guard.ts)：统一执行前检查、快照、写结果状态及防重。
- [`src/policy/approval.ts`](../../src/policy/approval.ts)：写入状态审计事件。
- [`src/app/session.ts`](../../src/app/session.ts)、[`src/agent/runtime.ts`](../../src/agent/runtime.ts)、[`src/workflow/services.ts`](../../src/workflow/services.ts)：会话 Guard 传递。
- [`src/mcp/adapter.ts`](../../src/mcp/adapter.ts)、[`src/mcp/client.ts`](../../src/mcp/client.ts)、[`src/mcp/manager.ts`](../../src/mcp/manager.ts)：MCP 故障与关闭边界。
- [`src/eval/tool-policy-safety.ts`](../../src/eval/tool-policy-safety.ts)、[`scripts/eval-tool-safety.ts`](../../scripts/eval-tool-safety.ts)：40 项案例及独立命令。
- [`tests/tool-policy-safety.test.ts`](../../tests/tool-policy-safety.test.ts)、[`tests/mcp-client-safety.test.ts`](../../tests/mcp-client-safety.test.ts)：矩阵、评分反例、Guard 令牌隔离与本地真实 SDK 测试。
