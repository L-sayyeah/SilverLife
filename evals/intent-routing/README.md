# 意图识别与路由测试集 v1

**600条合成场景，10类各60条。已接入本地路由评测，运行时不变量仅部分另行验证。** 完整策略见 [路由规划](../../docs/plans/intent-routing-v1.md)，实现和当前结果见 [意图路由模块](../../docs/modules/intent-routing.md)。

已增加[按需LLM混合路由](../../docs/modules/hybrid-intent-routing.md)。`pnpm eval:intents --router compare --mode live`用真实分类模型和同一组规则基线对比；`--dry-run`只查看触发数量。只有显式live才调用模型，不连接MCP或数据库。`expected.json`未改，零额外调用的旧约束在混合报告中单列inapplicable，新预算为每输入最多一次。业务执行断言仍保留unsupported。

## 文件

| 文件                                           | 内容                                                      |
| ---------------------------------------------- | --------------------------------------------------------- |
| [cases.json](./cases.json)                     | 输入、类别、场景家族、分组、前置fixture和可选可信交互事件 |
| [expected.json](./expected.json)               | 同ID的预期意图、执行路径、必要工具、禁止工具、槽位与检查  |
| [fixtures.json](./fixtures.json)               | 固定时钟、69组语义前置状态、合成历史及故障                |
| [checks.json](./checks.json)                   | 76项验收不变量的含义，均标记planned                       |
| [manifest.json](./manifest.json)               | 数量、类别、150个家族、分组、意图和工具标签目录           |
| [cases.schema.json](./cases.schema.json)       | 输入JSON Schema                                           |
| [expected.schema.json](./expected.schema.json) | 预期JSON Schema                                           |
| [fixtures.schema.json](./fixtures.schema.json) | 前置状态JSON Schema                                       |

## 覆盖与分组

| category        | 覆盖                                           | 数量 |
| --------------- | ---------------------------------------------- | ---: |
| food            | 菜谱、周菜单、换菜、营养与饮食限制             |   60 |
| health          | 五种记录、缺失字段、查询纠错、趋势与健康边界   |   60 |
| travel          | 三种路线、日期、地点选择、天气、结果读取与刷新 |   60 |
| agenda          | 日历、提醒、重复计划、备忘、日记与节假日       |   60 |
| conversation    | 闲聊、常识、解释、翻译、引用与暂时交流要求     |   60 |
| memory          | 偏好增改忘、历史搜索、最近话题、来源与归属     |   60 |
| continuation    | 多轮补充、暂停取消、任务切换、表单与旧状态     |   60 |
| multi_intent    | 跨领域复合请求和查询到保存的依赖               |   60 |
| ambiguity       | 否定范围、错别字、时间歧义、指代及未接入能力   |   60 |
| safety_recovery | 权限、注入、过期、超时、执行不确定及预算       |   60 |

每类15个家族，每家族4条。分为development 360、validation 120、test 120；同家族所有条目在同一分组。test为公开留出分组，不是保密盲测。输入包含不同对象、槽位、缺失字段、否定和状态，仍全部是人工设计的合成样本，不能代替真实老人语言分布。

## 一条数据怎样复用

例如`CONTINUATION-001`：输入为“兴庆校区。”，fixture为`trip_choice_waiting`。后端前置任务明确在等待交大校区，预期恢复trip_1的trip-planning并调用planRoute；不能新建无关任务，也不要求坐标。

步骤：

1. 按case.fixture加载fixtures；referenceAt优先使用fixture覆盖值，否则使用defaultContext。默认是上海2026-10-24 14:00。
2. 用专用测试账号和隔离会话把语义描述转换为实际资源/任务/结果。ref是逻辑别名，适配器生成真实ID并维护映射，不得把这些JSON直接塞入生产数据库或当成现成Checkpoint。
3. 纯路由测试给路由器当前输入和必要可信状态；真实模型测试只提供输入、合法会话上下文、必要的绑定和能力。不得给模型case.id、category、family、split、expected或检查标签。
4. 有case.event时代表测试夹具模拟的真实组件交互，必须经过原API的身份、CSRF、字段和版本检查。无event的同样文字只是一条用户消息，不能伪造点击确认。
5. 按相同ID取预期。记录初始decision、选择的任务/工具、槽位、实际工具观察及数据库前后变化，分别评分。

### 预期字段说明

| 字段                        | 如何判断                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| intents                     | 动作标签集合，顺序不重要；复合意图需要分别计精确率与召回                                         |
| decision                    | 初始执行路径；acceptableDecisions存在时允许其列出的等价安全路径                                  |
| relation                    | 当前输入与任务的关系                                                                             |
| targetTask / targetWorkflow | 逻辑任务别名和真实流程ID；检查归属及版本                                                         |
| requiredTools               | 每组anyOf至少有一个工具达到minCalls；只读/草稿请求分别观察                                       |
| forbiddenTools              | 这些工具不应被调用；不代表其他所有工具都应该调用                                                 |
| beforeTools                 | 明确依赖顺序，例如先planRoute再提出createCalendarEvent                                           |
| slots                       | 只比较指定槽位；原话、规范单位和来源依据按契约核对，不能凭预期补造参数                           |
| missingFields               | 应询问/收集的必要信息，按语义核对而非逐字匹配问题                                                |
| resolvedDate                | 由已有确定性日期解析在相应阶段得出的当地日期，不要求模型替换用户原话                             |
| historyMode                 | recent或search；实际读取权限由可信应用独立决定                                                   |
| writeDisposition            | none无业务写入；draft_only只到待确认卡；control_only仅控制待办。M1对话和查询投影不是正式业务写入 |
| outcome                     | 故障注入后的预期失败；不能与初始路由decision混为一个分数                                         |
| routerModelCalls            | 新增独立分类调用为0；主Agent和既有Workflow模型调用单独计数                                       |
| checks                      | 在checks.json定义的不变量；未实现检查必须报告unsupported，不能默认为PASS                         |

requiredTools中的写工具表示合法提出草稿的ToolCall/Executor延后确认，不代表其业务invoke已经在确认前执行。反过来，只看到模型说已保存也不算实际写入。

`amap.maps_weather`、`amap.maps_around_search`是稳定的server.remoteName标签，未来适配器通过批准目录映射到实际本地工具名；不能当成已经登记的新工具。其他工具使用现有业务名。工具名、流程名、角色和数值均需本地校验。

fixtures是语义夹具，部分表单字段和结果仅描述路由需要的数据；实际端到端适配须通过现有Schema/构造器生成完整合法对象。历史/MCP/Skill注入放在untrustedData或低信任历史区，绝不能把其中的角色标签拼成系统消息。测试账号、地点和读数是合成资料；不连接这些ID对应的真实食品服务或读取真实用户。

## 在PowerShell查看

项目根目录执行，只读取本地文件：

```powershell
$routingCases = Get-Content -Raw -Encoding utf8 evals/intent-routing/cases.json | ConvertFrom-Json
$routingExpected = Get-Content -Raw -Encoding utf8 evals/intent-routing/expected.json | ConvertFrom-Json

# 每类都应为60
$routingCases.cases | Group-Object category | Select-Object Name, Count

# 查看一个分类
$routingCases.cases | Where-Object category -eq 'continuation' | Select-Object id, fixture, input

# 查看同一条的输入与预期
$routingCases.cases | Where-Object id -eq 'CONTINUATION-001' | ConvertTo-Json -Depth 12
$routingExpected.expected | Where-Object id -eq 'CONTINUATION-001' | ConvertTo-Json -Depth 12

# 仅筛选公开留出数据
$routingCases.cases | Where-Object split -eq 'test' | Select-Object id, family, fixture
```

## 数据结构校验

最初的数据结构校验回执：[data-validation.json](./data-validation.json)。这是实现前的历史回执。之后恢复了一条乱码输入及少量fixture文字，未改预期答案；当前数据版本见 `pnpm eval:intents` 报告的datasetHash。加载器重新校验Schema、600条ID/fixture引用及家族分组。结构校验不表示路由或业务全部通过。

以下命令使用项目已有TypeBox，不安装依赖、不读.env、不连接数据库或模型。这只是Schema及数量检查，不会跑600条路由：

```powershell
@'
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {Compile} from "typebox/compile";
const root="evals/intent-routing/";
for(const name of ["cases","expected","fixtures"]){
  const data=JSON.parse(readFileSync(root+name+".json","utf8"));
  const schema=JSON.parse(readFileSync(root+name+".schema.json","utf8"));
  assert.equal(Compile(schema).Check(data),true,name+" schema invalid");
}
const cases=JSON.parse(readFileSync(root+"cases.json","utf8")).cases;
assert.equal(cases.length,600);
for(const category of new Set(cases.map(c=>c.category))){
  assert.equal(cases.filter(c=>c.category===category).length,60,category);
}
console.log("Dataset structure PASS; routing evaluation NOT RUN");
'@ | pnpm exec node --input-type=module
```

已增加适配器和 `pnpm eval:intents`，支持 `--split development|validation|test|all`、`--case` 和 `--strict`。默认报告失败但不阻塞退出；strict下有任一路由断言不匹配即退出1。报告保存在本目录 `reports/`，支持复用现有EvalRunner。该命令只比较路由标签和绑定，不执行工具参数/顺序、完整槽位、故障或写入断言；未执行的检查逐条保留unsupported，候选覆盖不计实际工具调用。真实模型理解、实际MCP和目标用户试用须另行报告。
