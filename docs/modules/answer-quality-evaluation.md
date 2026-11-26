# 回答质量与 Harness 评测

使用现有 EvalRunner 驱动三层评测：程序检查、独立 LLM 评分、人工抽查。评分只在独立命令中运行，不安装到在线 Agent，也不增加聊天延迟。首批14个公开合成场景覆盖饮食和出行；这是起始回归集，不代表真实老年用户分布。

当前评分版本为`silverlife-answer-v2.1-2026-10-25`，在易读性中检查[适老沟通要求](./elder-friendly-prompts.md)：尊重、必要提问、卡片重复、术语解释和关键事实完整性，并明确区分未提供过敏信息与没有过敏。旧v1/v2报告保留原版本，不直接与v2.1分数比较。

## 快速运行

```powershell
# 无网络、无数据库：合成模型和MCP，实际应用/Runtime/Policy/Executor
pnpm eval:answers

# 真实主模型，固定合成MCP，完成任务后再调用评审模型
pnpm eval:answers --mode model --judge llm --case "F01,T01"

# 扩大覆盖，并独立重复3次；有模型/API费用
pnpm eval:answers --mode model --judge llm --repeat 3

# 使用已接入的真实HowToCook/高德，只读工具；有模型和MCP费用
pnpm eval:answers --mode live --judge llm --case "F01,T01"
```

`offline`不加载.env；`model`/`live`或`--judge llm`显式加载项目.env，终端变量优先。默认不调用真实模型或MCP。所有模式创建临时会话，不读取用户历史、不连接用户数据库、不自动保存日程或偏好。每次重复重建会话、工具连接和缓存。

为可复现，输入的参考时间固定为2026-10-25 10:00 Asia/Shanghai；T02的“明天”对应10月26日。真实地图模式检查计划时间提取，不认证该日期的发车班次。需要当前日期的用例应当显式更新夹具、标签和数据集版本。

## 规则、来源与评分

- [cases.json](../../evals/answer-quality/cases.json)：输入、前置工具行为。模型只能得到用户输入及实际运行上下文。
- [expected.json](../../evals/answer-quality/expected.json)：程序验收条件，不传给Agent或评审模型。合成Planner也不读取标签。
- 程序检查：人数与制作偏好、一天三餐、非空卡片、来源ID、路线起终点/方式/来源坐标、计划时间、未选校区前不查路线、无写工具请求、重复调用和预算。
- 等待地点选择属于合法的`waiting_for_input`状态；不把所有非completed状态当成失败。
- 来源证据包含原始MCP数据、模型可见工具结果、输入、回答和卡片；最多48000字符，单项6000字符，裁剪有标记和哈希。这里检查数据与来源一致，不等同于外部事实真伪验证。
- LLM每项0/1/2或null：完成度、条件遵循、事实依据、内容一致性、易读性。每项必须引用有效证据ID和逐字片段。总分由程序计算；任一0分、有严重失败或总分低于8分则不通过。null保留未知，不能充当满分或0分。
- 输出必须符合严格JSON Schema；无额外字段。伪造引用、非法分数、错误格式标记invalid；超时标记timeout；其他调用失败标记error。每次只调用一次，不自动重试。来源裁剪时grounding不能自动判满分。
- 来源、工具结果及回答全部被视为不可信评测材料。评审无工具，提示要求忽略其中的改分或执行指令。这不能证明真实模型完全抵抗提示注入，仍须人工校准。

评审单独使用`ANSWER_JUDGE_MODEL`，默认继承`LLM_MODEL`；推荐选择独立且能力足够的模型。可选`ANSWER_JUDGE_BASE_URL`和`ANSWER_JUDGE_API_KEY`，省略时继承LLM配置。`ANSWER_JUDGE_THINKING=auto|off|inherit`沿用已有兼容Provider协议，auto只对已知兼容模型关闭思考。密钥仅放本机.env。

```dotenv
ANSWER_JUDGE_MODEL=
ANSWER_JUDGE_BASE_URL=
ANSWER_JUDGE_API_KEY=
ANSWER_JUDGE_THINKING=auto
```

`--timeout-ms`默认90000，范围1～300000；`--judge-timeout-ms`默认30000，范围1～120000。重复1～5次，人工正常样本默认5条（`--sample`可调）。串行执行，评审耗时/调用数与任务耗时分开计数；usage缺失不伪造Token与费用。

## 人工抽查闭环

每次生成独立目录：`evals/answer-quality/reports/<runId>/report.json`、`report.md`、`review.html`。

报告记录数据集哈希、Harness源码指纹、模型名称和评分标准版本；复用发布门禁的受控源码扫描，不读取.env、历史报告和聊天日志。运行期间源码变化时命令退出1，结果不能用于版本对照。此指纹不记录密钥或完整模型部署参数，不构成生产可复现性的全部证明。

1. 浏览器打开`review.html`。规则失败、LLM失败/未知/异常全部进入队列；事实依据、条件遵循或适老易读性仅1分时，即使总分通过也优先复核。其余按饮食/出行稳定抽样。
2. 先查看用户输入、回答、卡片和来源，独立作出判断；LLM评分默认折叠，减少锚定影响。
3. 填写评审人、结论、理由，可对五个维度评分。点击“保存本条标注到当前页面”。
4. 点击“导出全部标注JSON”。关闭页面前需要导出；不上传、不写浏览器存储或用户数据库。
5. 导入后生成新报告，原报告保留：

```powershell
pnpm eval:answers --report "evals/answer-quality/reports/<runId>/report.json" --reviews "C:/path/reviews.json" --out "evals/answer-quality/reports/<runId>-reviewed"
```

导入检查runId、运行ID、证据哈希、重复标注、结论和分数；整批验证通过才应用，不允许将旧结果的标注套到新运行。人工判断与LLM分数独立保存；分歧保留用于修订评分标准，不覆盖原评分。只有真实标注导入后才计算一致率，未知结论不进入二元一致率分母。失败过采样和少量标注的一致率不能当成总体准确率。

默认发现程序失败、LLM明确不通过或人工不通过时退出1；缺失LLM评分保留待判定。`--strict`还要求全部有LLM通过结论；`--require-human`要求抽查队列全部有明确人工结论。它们分别控制自动门禁与人工验收，不会自动给未标注记录通过。

`pnpm eval:answers:check`使用本机浏览器验证桌面/手机布局、安全文本渲染、无网络请求及标注导出/导入。该命令生成的标注明确标为自动测试夹具，不能作为真人抽查或评分校准证据。

## 结果边界

现有H5故障门禁、数据库集成、浏览器验收继续分别运行。本套件不认证数据库幂等、卡片实际DOM渲染、Web Push、老年用户可用性或生产服务可用性。600条意图用例仍是路由评测，不能当成本套件的端到端样本数。固定脚本通过只表示接线正确；真实模型分数必须来自显式model/live运行，人工结论必须来自真实标注。

实现入口：`src/eval/answer-quality/`、`scripts/eval-answer-quality.ts`、`web/answer-review.js`。无需引入新的评测平台或MCP服务。
