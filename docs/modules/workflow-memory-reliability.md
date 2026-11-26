# H5.3：Workflow & Memory Reliability

## 运行与验收

```powershell
# 全部 31 项本地故障案例，不需要任何 API Key
pnpm eval:workflow

# PowerShell 多个 ID 使用引号，不使用反斜杠续行
pnpm eval:workflow --case "WF07,WF08,MM06,MM10"
pnpm eval:workflow --out evals/workflow-memory/reports/experiment-1

pnpm exec vitest run tests/workflow-memory-reliability.test.ts tests/workflow-checkpoint.test.ts tests/session-memory.test.ts
pnpm check
```

报告位于已忽略的 `evals/workflow-memory/reports/offline-latest.json` 和 `offline-latest.md`。复用已有 EvalRunner、案例筛选、用量汇总和报告写入，增加独立的 `workflow-memory-reliability` 评分和报告标题。每项保留预期值、实际值及判定；缺少证据、实际值不符、案例异常和未知 ID 均不能通过。筛选运行只验收所选案例。

使用真实 Runner、内存 CheckpointStore、Session 和 AgentRuntime；替换存储方法注入提交前失败、提交后应答丢失以及确认读失败。并发通过 Promise 屏障控制，业务副作用使用计数器，不连接外部服务，不衡量真实模型质量或服务延迟。

## 1. 明确可恢复边界

在运行中的 Snapshot 增加可选字段 `executionState`：

| 状态                                 | 含义                                                 | 恢复行为                                            |
| ------------------------------------ | ---------------------------------------------------- | --------------------------------------------------- |
| `running` + `ready`                  | 初始状态或上一业务步骤的结果已经提交，下一步尚未领取 | CAS 领取后继续下一步                                |
| `running` + `executing`              | 当前步骤已领取，可能已经产生副作用                   | 拒绝自动重放，需要业务核查                          |
| `running` 无标记                     | 旧版记录，无法确定步骤是否开始                       | 同样拒绝自动重放                                    |
| `waiting_for_input`                  | 已提交等待，业务状态和提示已保存                     | `resumeById` 用用户补充输入，CAS 领取恢复步骤       |
| `completed` / `failed` / `cancelled` | 已提交终态                                           | 不能 resume 或 CAS 改写；recover 可直接读回既有结果 |

```mermaid
flowchart LR
  A[创建 ready] --> B[CAS 领取 executing]
  B --> C[执行当前步骤]
  C --> D[提交下一步 ready]
  D --> B
  C --> E[提交等待或终态]
```

每个步骤都先提交领取记录，再执行步骤；`step_started` 事件发生在领取成功之后。两个 Runner 使用同一 runId/revision 恢复时，只能有一个 CAS 成功。`next` 提交了业务状态和下一步骤后，恢复不会重新执行上一业务步骤。每一步增加一次本地 CAS，不增加模型或远端工具调用。

`recoverById(runId, revision, options)` 从 Store 加载、校验所属会话、Workflow、版本及业务 Schema：ready 继续运行，等待或终态直接返回，executing 拒绝。初始 ready 使用原始 `startContext.currentUserInput`；中间边界不把新的用户输入冒充原步骤输入。Registration 通过可选 `recover` 暴露该能力，Adapter 已实现；旧的自定义 Registration 无此方法时不能恢复 running 记录。

Snapshot 格式仍为 version 1，原有等待记录可恢复；旧 running 记录不会被推断成 ready。revision 是不透明的并发版本，新增领取提交后应始终使用实际返回的 revision，不能在调用方自行预测加几。

## 2. 存储报错不等于没有提交

Runner 对 create/CAS 的异常只进行一次读回：

- 存储内容与本次完整候选快照相同：确认提交，继续使用这个结果。
- 读回不一致或读取失败：抛出 `WorkflowCheckpointCommitError`，携带 runId/revision；不重发 CAS，也不再次执行业务。
- CAS 返回 false：按版本竞争失败处理，不执行业务。

Session 保存未确认的 Workflow 身份，下一轮先恢复该记录。若最终结果已经提交，直接返回结果并补存会话投影；若停在 ready，继续下一步；若处于 executing，停止并提示需要核查。没有未确认身份时，也会检查所属会话的 running 记录，避免静默重新请求 Agent 启动一份流程。多个活动记录要求明确选择，不随意恢复其中一个。

Checkpoint 校验额外拒绝不合法的状态字段组合；CAS 禁止累计用量回退，保持身份、起始上下文与终态不变。序列化拒绝 getter、隐藏字段、稀疏数组、数组额外属性和服务对象，不执行 getter。Store 与业务步骤接收独立 JSON 副本。非法步骤结果立即失败退出，避免未知 `kind` 导致重复执行同一步。

## 3. 会话提交与隔离

[`session-scope.ts`](../../src/app/session-scope.ts) 按同一个 MemoryStore 对象和 sessionId 共享进程内执行锁、写入 Guard 及待确认提交。不同会话隔离；同会话重建多个 Session 时，不能并发运行两个 Agent。每轮取得锁后重新读取最新上下文，避免旧 Session 实例覆盖新历史。传给 Agent 的历史也是副本。

上下文缓存先保存再更新本地历史；保存抛错时读回确认。若尚未确认，保留待提交候选，后续轮次只补交缓存，不重新调用 Agent 或业务步骤。Workflow 投影失败时还保留原始回复，存储恢复后返回已提交的业务结果。补存轮次用于恢复原任务，不同时执行这次新输入；普通 Agent 上下文补存会提示重新发送后续需求。尚未启动的 Workflow 申请不自动重试。

原始 Agent Run 与可见会话日志写入失败会发出 `session_error`，错误类型为 `SessionMemoryWriteError`，不将已经确认完成的任务改为失败，也不自动重试追加日志。业务 Checkpoint、上下文缓存与诊断事件不是跨 Store 的原子事务。

reset 先取消等待或 ready 的 Checkpoint，再清理存储，最后清空本地缓存。清理抛错时读回确认是否已完成；未确认清理不会提前清空本地历史。executing 或旧版不明确的 running 记录不能通过 reset/cancel 静默丢弃。会话的写入 Guard 仍跨 reset 保留。

## 故障矩阵

| ID        | 验收                                                           |
| --------- | -------------------------------------------------------------- |
| WF01–WF02 | 创建前失败业务为 0；创建后应答丢失读回确认                     |
| WF03–WF04 | 领取前失败不执行；领取后应答丢失执行一次                       |
| WF05–WF06 | 结果未提交不重放；结果已提交应答丢失不重复                     |
| WF07      | 提交下一步后应答和确认读失败，重建 Runner 只执行下一步         |
| WF08–WF09 | 等待恢复、ready 恢复的并发竞争只有一个成功                     |
| WF10      | executing 及旧版无标记记录不自动恢复                           |
| WF11–WF12 | 终态/旧版本不能 resume；外会话不能恢复或取消                   |
| WF13–WF14 | 伪造状态不能覆盖 Store；取消与恢复互斥                         |
| WF15–WF18 | 非法结果不循环、累计用量不可回退、严格 JSON 和快照隔离         |
| WF19–WF20 | 初始恢复保留原始输入；读取失败不执行业务                       |
| WF21      | 最终结果确认失败后只读回已提交结果                             |
| MM01–MM02 | 同会话多实例互斥及最新历史，不同会话隔离                       |
| MM03–MM04 | 上下文提交前失败只补交；提交后丢应答读回确认                   |
| MM05      | 诊断写入失败不重新执行任务                                     |
| MM06      | Workflow 投影失败只补存结果                                    |
| MM07–MM09 | 未知流程阻止新任务/reset、reset 失败保留历史、取消丢弃迟到结果 |
| MM10      | Session 恢复未确认终态，不再请求 Agent 或重启 Workflow         |

## 边界

当前 Checkpoint 与 Memory 仍是进程内实现。重建 Runner/Session 是共享现有 Store；不代表进程重启、机器故障后仍有数据。会话执行锁、待确认缓存、写入 Guard 与待确认 Workflow 身份只在本进程及同 Store 对象内共享。已完成 Checkpoint 的最终投影补存还依赖这份进程内待确认身份，尚未实现跨进程 outbox。

真实数据库适配器必须提供原子的版本 CAS，并保证已确认写入的可见性与持久性；只提供相同方法名不足以保证这些属性。没有引入分布式租约或 fencing。Workflow 定义变更仍需业务迁移方案；version 1 是快照格式版本，不是业务定义版本。

业务副作用与 Checkpoint 不属于同一事务，不能宣称外部 exactly-once。步骤已执行而结果未提交时选择停止核查；没有自动重试、自动补偿或通用解除命令。实际外部写入仍需服务端幂等键、可查询操作状态和对账。取消停止结果提交和后续步骤，不能强制终止不配合的 JavaScript 或撤销已发生的远端写入。

上下文角色与注入矩阵见 [H5.4 说明](./context-injection.md)；综合发布门槛见 [H5.5 说明](./release-gate.md)。

## 文件入口

- [`runner.ts`](../../src/workflow/runner.ts)、[`types.ts`](../../src/workflow/types.ts)、[`errors.ts`](../../src/workflow/errors.ts)：执行标记、领取、读回确认及恢复 API。
- [`checkpoint.ts`](../../src/memory/checkpoint.ts)、[`json.ts`](../../src/memory/json.ts)：状态、CAS 与序列化校验。
- [`session.ts`](../../src/app/session.ts)、[`session-scope.ts`](../../src/app/session-scope.ts)：同会话互斥及待提交状态。
- [`adapter.ts`](../../src/workflow/adapter.ts)、[`registry.ts`](../../src/workflow/registry.ts)：注册级恢复入口。
- [`workflow-memory-reliability.ts`](../../src/eval/workflow-memory-reliability.ts)、[`eval-workflow-memory.ts`](../../scripts/eval-workflow-memory.ts)：故障夹具和独立命令。
- [`workflow-memory-reliability.test.ts`](../../tests/workflow-memory-reliability.test.ts)：矩阵、评分反例、报告与 CLI 验收。
