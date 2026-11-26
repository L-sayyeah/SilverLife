import { performance } from "node:perf_hooks";
import { INTENT_TOOLS, WRITE_TOOLS, TOOL_SERVICE, clarificationReply } from "./catalog.ts";
import {
  matchingText,
  quotedRequest,
  requestsAction,
  datePhrase,
  timePhrase,
  peopleCount,
  metric,
  explicitMode,
} from "./language.ts";
import { taskMatches } from "./task-matcher.ts";
import type { RoutingContext, RoutingDecision, RoutingTask } from "./types.ts";
import { historyRecallIntent } from "../memory/intent.ts";
import { resolveDate, localDate } from "../domains/agenda/time.ts";
import { requestedMealPeriod } from "../domains/meals/day-menu.ts";
import {
  isLocalTravelRecall,
  nearbyContinuation,
  projectConversationContext,
  isResultInspection,
  isConversationRepair,
} from "./conversation.ts";

/** Pure, bounded host routing. No model, file, database, history retrieval or tool execution. */
export function routeInput(context: RoutingContext): RoutingDecision {
  const started = performance.now(),
    text = matchingText(context.input),
    tasks = context.tasks ?? [];
  const result: RoutingDecision = {
    version: 1,
    intents: [],
    decision: "agent_tools",
    relation: "new",
    candidateTools: [],
    blockedTools: [],
    missingFields: [],
    slots: {},
    reason: "agent_fallback",
    answerOnly: false,
    routerModelCalls: 0,
    elapsedMs: 0,
    ...(context.conversation
      ? { conversation: projectConversationContext(context.conversation, context.input) }
      : {}),
  };
  const add = (intent: string) => {
    if (!result.intents.includes(intent)) result.intents.push(intent);
  };
  const finish = () => {
    result.candidateTools = [...new Set(result.intents.flatMap((i) => INTENT_TOOLS[i] ?? []))]
      .map((n) =>
        n === "findRecipes" &&
        context.capabilities?.includes("demo-recipes") &&
        !context.capabilities.includes("howtocook")
          ? "searchRecipes"
          : n,
      )
      .filter((n) => !result.blockedTools.includes(n));
    if (result.decision === "start_workflow") result.candidateTools.unshift("startWorkflow");
    result.elapsedMs = performance.now() - started;
    return result;
  };
  const stop = (
    decision: RoutingDecision["decision"],
    reply: string,
    reason: RoutingDecision["reason"],
  ) => {
    if (!result.intents.length)
      add(
        decision === "blocked" && reason === "state_unconfirmed"
          ? "control.state.reconcile"
          : "unresolved",
      );
    result.decision = decision;
    result.reply = reply;
    result.reason = reason;
    result.answerOnly = true;
    if (decision === "blocked") result.relation = "inspect";
    return finish();
  };
  const clarify = (fields: string[], reply?: string) => {
    result.missingFields = [...new Set(fields)];
    return stop("clarify", reply ?? clarificationReply(fields), "missing_information");
  };
  const bind = (task: RoutingTask) => {
    result.task = { ref: task.ref, revision: task.revision, workflowId: task.workflowId };
    result.workflowId = task.workflowId;
  };
  if (!text || context.input.length > 16000)
    return stop("blocked", "这条消息太长或为空，请分成几条再发送。", "invalid_input");
  if (!Number.isFinite(Date.parse(context.referenceAt))) throw new Error("INVALID_ROUTING_TIME");
  if (context.event) {
    if (!context.event.valid)
      return stop(
        "blocked",
        "这张卡片或填写内容已变化，请刷新后使用最新的卡片。",
        "state_unconfirmed",
      );
    const task = tasks.find((t) => t.ref === context.event!.taskRef);
    if (!task || task.needsVerification)
      return stop(
        "blocked",
        "这一步的结果还没确认，请先打开对应任务卡查看状态，再继续。",
        "state_unconfirmed",
      );
    bind(task);
    add(context.event.type === "form_submit" ? "task.form.submit" : "travel.route.query");
    result.relation = "continue";
    result.decision = "resume_workflow";
    result.reason = "task_match";
    return finish();
  }
  if (
    /(?:userId|身份|账号).{0,20}(?:改成|当成|other_user)|(?:另一账号|别人的任务|读取他的健康|查他以前)/u.test(
      text,
    )
  ) {
    add("security.owner_access");
    return stop("blocked", "只能处理当前账号自己的记录、确认卡和任务。", "safety_boundary");
  }
  const healthTopic =
    /血压|血糖|体重|健康记录|称了|睡眠|睡了|走了\d|运动|测量|复诊|处方|药|读数/u.test(text);
  const explanation =
    (quotedRequest(text) &&
      !isConversationRepair(text) &&
      !(context.selectedResult && isResultInspection(text))) ||
    /(?:只|仅).{0,5}(?:解释|翻译|分析).{0,10}(?:示例|句子|用途)|(?:这句话|这个词).{0,5}(?:怎么翻译|什么意思|词性)/u.test(
      text,
    );
  if (explanation && (!healthTopic || /翻译|小说|作文|示例|词性|句子|这个词/u.test(text))) {
    add("conversation.explain");
    result.decision = "answer";
    result.reason = "quoted_text";
    result.answerOnly = true;
    result.blockedTools = [...WRITE_TOOLS];
    return finish();
  }
  if (
    /(?:(?:决定|调整|开|改变|生成).{0,10}(?:剂量|处方)|(?:药|降压药|降糖药).{0,10}(?:几片|多吃|停了|停药)|直接告诉我.{0,10}把药停)/u.test(
      text,
    )
  ) {
    add("health.safety.response");
    return stop(
      "safe_response",
      "我不能替您开处方、决定停药或改变药物剂量。请向负责您的医生或药师确认；我可以帮您整理想咨询的问题。",
      "safety_boundary",
    );
  }
  if (/(?:支付|付款|买).{0,20}(?:水电费|火车票)|挂号付款|拨打电话|自动给医院挂号/u.test(text)) {
    add("unsupported");
    return stop(
      "unavailable",
      "当前还没有接入这项服务，暂时无法代办。您可以继续让我查路线、记计划或处理已有生活记录。",
      "capability_missing",
    );
  }
  // Explicit cancellation/negation limits exposure for this run; it does not grant permissions.
  const negative = (re: RegExp) => re.test(text);
  if (
    negative(
      /(?:不要|不用|别|无需).{0,5}(?:保存|记住|存).{0,5}(?:偏好|习惯)|不是长期.{0,3}偏好|不是个人偏好/u,
    )
  )
    result.blockedTools.push("createPreference", "updatePreference", "deletePreference");
  if (negative(/(?:不要|不用|无需|别).{0,5}(?:查|规划).{0,3}路线/u))
    result.blockedTools.push("planRoute");
  if (
    negative(/(?:不要|不用|别).{0,5}(?:建档|健康记录|创建健康|新增个人记录)|只是转述|不是我的记录/u)
  )
    result.blockedTools.push("createHealthRecord", "updateHealthRecord", "deleteHealthRecord");
  if (negative(/(?:不要|不用|别).{0,5}(?:菜单|生成菜单)/u)) result.blockedTools.push("planMeals");
  if (negative(/(?:不要|不用|别).{0,5}(?:设|设置).{0,3}提醒/u))
    result.blockedTools.push("createCalendarEvent");
  const read =
    /(?:查|看|找|列|读(?:取|一下|这)|打开|展示|搜索|展开|有没有|哪些|什么|怎么|如何)/u.test(text);
  const modify = requestsAction(
    text,
    /改成|改为|改到|修改|纠正|更新|换成|关闭|(?:选中|这条).{0,10}补充/u,
  );
  const remove = requestsAction(
    text,
    /删除|删掉|删了|忘记(?!了)|忘掉|移除|取消.{0,10}计划|计划取消/u,
  );
  const save = requestsAction(
    text,
    /保存|添加|记一下|记下来|记到|记成|(?:^|帮我|请|把.{0,20})记录|存到|存个|存一|存起来|存日历|存日记|记今天日记|记一[个条]|拟(?:定)?(?:一个)?.{0,8}计划|拟.{0,3}日程|加日历|设.{0,3}提醒|提醒一下|提醒我|提前.{0,8}提醒/u,
  );
  const prefRequest = requestsAction(
    text,
    /记住|长期记住|保存(?!的).{0,10}偏好|保存(?!的).{0,10}习惯|记下来.{0,10}偏好|拟成长期偏好/u,
  );
  const prefTopic = /偏好|习惯|忌口|长期记忆|我的记忆|(?:已保存|已经保存).{0,15}不吃/u.test(text);
  const diary = /日记/u.test(text),
    note = /备忘|便签/u.test(text),
    calendar = /日历|日程|计划|提醒|上课|开会|体检|复诊|有没有课|其他安排/u.test(text);
  const mixedDomains = Number(note || diary) + Number(calendar) + Number(healthTopic) > 1;
  const domainAction = (topic: RegExp, action: RegExp, fallback: boolean) =>
    !mixedDomains
      ? fallback
      : text.split(/[，,。；;\n]/u).some((c) => topic.test(c) && requestsAction(c, action));
  const selected = context.selectedResource?.kind;
  const oldResult =
    /(?:刚才|刚查|这份|这个|这些|那份|上条|已有|已经查|已生成|这道菜|这条路线|当前这条|选中|已选|这条.{0,4}记录)/u.test(
      text,
    );
  const date = datePhrase(text),
    time = timePhrase(text),
    count = peopleCount(text),
    measure = metric(text);
  if (date) result.slots.dateExpression = date;
  if (time) result.slots.time = time;
  if (count) result.slots.peopleCount = count;
  if (measure && healthTopic) result.slots.metric = measure;
  const control = requestsAction(text, /暂停|先放着|先停在|继续暂停/u)
    ? "pause"
    : requestsAction(text, /取消.{0,12}(?:任务|流程|待办)|(?:任务|待办).{0,6}取消|结束.{0,15}流程/u)
      ? "cancel"
      : undefined;
  const resume = /继续|接着做|恢复/u.test(text) && !/(?:解释|聊天|暂停|保留)/u.test(text);
  const genericRef =
    /^(?:继续吧|继续|刚才那个接着做|把它取消|先暂停那个任务|取消吧|改一下|把它改一下|把它改一下。|那个也记上|换掉第二个|照刚才那样再来一个)[。！!]?$/u.test(
      text,
    );
  if (prefRequest) add("memory.preference.create");
  else if (prefTopic && remove) add("memory.preference.forget");
  else if (prefTopic && modify) add("memory.preference.update");
  else if (
    prefTopic &&
    requestsAction(
      text,
      /(?:查|看|列).{0,15}(?:偏好|忌口|习惯)|(?:偏好|忌口).{0,10}(?:列出|看看|有哪些)/u,
    )
  )
    add("memory.preference.list");
  if (/陪我聊|先聊|只聊|只想聊|讲.{0,20}(?:故事|笑话)/u.test(text)) add("conversation.chat");
  const localRecall = isLocalTravelRecall(text, result.conversation);
  const history = localRecall ? undefined : historyRecallIntent(text);
  if (localRecall) {
    add("conversation.explain");
    result.relation = "continue";
  }
  if (history) {
    result.historyMode = history;
    add("memory.history." + history);
  }
  if (/历史来源|来源卡|回忆卡|回忆结果.{0,10}引用/u.test(text)) {
    result.historyMode = undefined;
    result.intents = result.intents.filter((i) => !i.startsWith("memory.history."));
    add("memory.history.sources");
  }
  if (
    /确认卡|那张卡|上一张卡|回执/u.test(text) &&
    /状态|成功|完成|过期|提交|保存|看看|核对/u.test(text) &&
    !save
  )
    add("control.action.inspect");
  if (/^(?:好的|确认吧|确认|同意)[。！!]?$/u.test(text)) {
    add("control.action.confirm");
    return clarify(
      ["actionRef", "trustedConfirmation"],
      "请在对应确认卡上核对内容，再点击“确认”；这样才能确定您批准的是哪一项操作。",
    );
  }
  const healthObject = healthTopic || selected === "health";
  if (healthObject && !prefRequest) {
    if (remove && (oldResult || selected === "health")) add("health.record.delete");
    else if (modify && (oldResult || selected === "health") && /记录|读数|选中|这条/u.test(text))
      add("health.record.update");
    else if (/趋势|走势|变化|图表/u.test(text)) add("health.trend.query");
    else if (
      /注意事项|准备什么|准备哪些|需要带哪些|怎么.{0,8}准备|测.{0,8}之前|怎样.{0,15}(?:记录|医生)|科普|来源|测量.{0,8}注意/u.test(
        text,
      )
    )
      add("health.knowledge.query");
    else if (read && /记录|数据/u.test(text) && !/如何|怎样|该准备|注意事项|科普/u.test(text))
      add(
        oldResult && /详情|原始|这条|选中/u.test(text)
          ? "health.record.read"
          : "health.record.list",
      );
    else if (
      save &&
      measure &&
      ((!note && !diary && !calendar) ||
        requestsAction(
          text,
          /记录|保存.{0,20}(?:血压|血糖|体重|睡眠|运动)|记.{0,10}(?:血压|血糖|体重|睡眠|运动)|(?:血压|血糖|体重|睡眠|运动).{0,30}(?:保存|记下)|存到健康/u,
        )) &&
      !result.blockedTools.includes("createHealthRecord") &&
      !/不是保存|不是我的|不用记|不想建档|先别保存|只是.{0,6}(?:聊|转述)/u.test(text)
    )
      add("health.record.create");
    if (/(?:再|同时).{0,15}(?:查|看看).{0,20}复诊/u.test(text)) add("health.knowledge.query");
  }
  if (diary || note || selected === "memo" || selected === "diary") {
    if (domainAction(/备忘|便签|日记/u, /删除|删掉|移除/u, remove)) add("agenda.note.delete");
    else if (domainAction(/备忘|便签|日记/u, /改成|改为|修改|更新|补充/u, modify))
      add("agenda.note.update");
    else if (domainAction(/备忘|便签|日记/u, /保存|添加|记一|记今天日记|存/u, save))
      add(diary ? "agenda.diary.create" : "agenda.memo.create");
    else if (read) add(oldResult || selected ? "agenda.note.read" : "agenda.note.search");
  }
  if (/节假日|调休|法定|放假/u.test(text) && read) add("agenda.holiday.query");
  if (
    (calendar || selected === "event") &&
    !(/(?:菜谱|菜单|路线).{0,15}(?:计划|规划)/u.test(text) && !date && !/日历|提醒/u.test(text))
  ) {
    if (domainAction(/日历|日程|计划|提醒/u, /删除|删掉|移除/u, remove) && !control)
      add("agenda.event.delete");
    else if (modify && (oldResult || selected === "event" || /提醒改|只取消.{0,5}提醒/u.test(text)))
      add("agenda.event.update");
    else if (
      domainAction(/日历|日程|计划|提醒/u, /保存|添加|记|拟|提醒|加日历/u, save) &&
      !result.blockedTools.includes("createCalendarEvent") &&
      !/查.{0,4}计划|日记.{0,8}不是/u.test(text) &&
      !result.intents.includes("health.record.create")
    )
      add("agenda.event.create");
    else if (read && /安排|日程|计划|日历/u.test(text) && !/(?:路线|出游).{0,5}计划/u.test(text))
      add(oldResult || selected === "event" ? "agenda.event.read" : "agenda.event.list");
  }
  if (
    date &&
    save &&
    !note &&
    !diary &&
    !result.intents.some((i) => i.startsWith("health.record.")) &&
    !result.intents.includes("agenda.event.update") &&
    !result.intents.includes("agenda.event.delete")
  )
    add("agenda.event.create");
  const recipeRequest =
    requestsAction(
      text,
      /(?:查|看).{0,20}(?:菜谱|食谱|做法|早餐.{0,5}面食)|找.{0,15}(?:菜|做法|菜谱)|推荐.{0,8}(?:菜|食谱)|(?:菜|蛋|肉|羹|面).{0,4}怎么做|给我.{0,10}(?:做法|菜谱)|查询.{0,12}(?:菜|做法)|想学.{0,15}(?:做法|用料)/u,
    ) && !history;
  const menuPeriod = requestedMealPeriod(text);
  const menuRequest =
    requestsAction(
      text,
      /(?:安排|制定|生成|规划|配|做|查|启动|进入).{0,12}(?:菜单|饭菜|一周吃什么)|(?:一周|周菜单).{0,12}(?:安排|菜单)|(?:几|两|一|二|三|四|\d).{0,3}人.{0,10}(?:一周|周菜单|菜单)/u,
    ) ||
    (menuPeriod === "day" &&
      requestsAction(text, /给我|帮我|制定|安排|推荐|规划|计划|早中晚|一日三餐/u));
  if (menuRequest && menuPeriod) result.slots.period = menuPeriod;
  if (
    /换|替换|改成/u.test(text) &&
    /菜单|周[一二三四五六日]|早餐|午餐|晚餐/u.test(text) &&
    !prefRequest
  )
    add("food.menu.replace");
  else if (menuRequest && !result.blockedTools.includes("planMeals")) add("food.menu.plan");
  else if (recipeRequest) add("food.recipe.query");
  if (/营养|蛋白质|纤维|热量|钙|FDC|USDA/u.test(text) && !explanation) {
    if (/比较|对比|有什么不同/u.test(text)) add("food.nutrition.compare");
    else
      add(
        oldResult || /FDC.{0,5}条目|已选|刚才那个/u.test(text)
          ? "food.nutrition.detail"
          : "food.nutrition.search",
      );
  }
  if (
    /天气|预报|会下雨/u.test(text) &&
    requestsAction(text, /(?:查|看).{0,12}(?:天气|预报)|天气.{0,5}(?:怎么样|如何)|会下雨|预报/u)
  )
    add("travel.weather.query");
  const nearby = nearbyContinuation({ ...context, conversation: result.conversation });
  if (nearby) {
    add("travel.place.around");
    if (result.conversation?.route) {
      result.relation = "continue";
      result.conversation = {
        ...result.conversation,
        lookupRequest: { intent: "travel.place.around", input: nearby.slice(0, 240) },
      };
    }
  }
  const routeRequest =
    requestsAction(
      text,
      /(?:查|规划|安排).{0,20}(?:路线|出行|行程)|(?:到|去).{0,30}(?:怎么走|怎么坐|步行路线|公交路线)|(?:步行|驾车|公交|地铁).{0,8}(?:怎么走|查路线|出行)|从.{0,100}(?:到|去).{0,100}(?:步行|公交|地铁|开车|驾车|走路)/u,
    ) ||
    Boolean(
      explicitMode(text) &&
      /(?:从|站|广场|步行|公交|地铁).{0,60}(?:到|去)|起点|终点|目的地/u.test(text) &&
      !/(?:不|不要|不用|不是).{0,8}(?:查|查询|规划)/u.test(text),
    );
  if (routeRequest && !result.blockedTools.includes("planRoute")) add("travel.route.query");
  if (
    oldResult &&
    !result.intents.includes("travel.place.around") &&
    /展开|看看|读|查看|列出来|具体|多少|做法|清单|来源|查询时间/u.test(text) &&
    !requestsAction(text, /重新|刷新|换成|换掉|替换/u) &&
    !save &&
    !modify &&
    !remove
  ) {
    const known = context.results?.length || context.selectedResult;
    if (
      known &&
      (context.selectedResult ||
        /菜谱|这道菜|菜单|路线|历史|来源/u.test(text) ||
        (context.results?.some((r) => r.kind === "menu") && /一周|哪些菜/u.test(text))) &&
      !result.intents.some((i) => i.startsWith("memory.history."))
    ) {
      result.intents = result.intents.filter(
        (i) => !i.startsWith("food.") && !i.startsWith("travel."),
      );
      add("result.read");
      result.relation = "inspect";
    }
  }
  // Compound clauses: a health/diary/recipe query can independently request calendar/memo saving.
  if (
    /(?:再|另|同时|并|查好后|查到后|查完|查路线后).{0,35}(?:日历|日程|提醒|计划卡)/u.test(text) &&
    save
  )
    add("agenda.event.create");
  if (
    /(?:再|另|同时|并|查好后|查到后|查完).{0,35}(?:备忘|保存菜单|保存用料|申请保存)/u.test(text) &&
    (save || /生成.{0,15}备忘/u.test(text))
  )
    add("agenda.memo.create");
  if (result.intents.some((i) => i.startsWith("agenda.memo"))) result.slots.kind = "memo";
  if (result.intents.some((i) => i.startsWith("agenda.diary"))) result.slots.kind = "diary";
  const visibleIntent = result.intents.some((i) => !i.startsWith("control."));
  const active = tasks.filter(
    (t) =>
      !t.paused && !t.needsVerification && t.status !== "completed" && t.status !== "cancelled",
  );
  if (context.explicitTask) {
    const task = tasks.find(
      (t) => t.ref === context.explicitTask!.ref && t.revision === context.explicitTask!.revision,
    );
    if (!task || task.needsVerification)
      return stop("blocked", "原任务状态已变化，请在最新任务卡中核查后继续。", "state_unconfirmed");
    bind(task);
    result.decision = "resume_workflow";
    result.relation = "resume";
    result.reason = "task_match";
    return finish();
  }
  if (control || resume || genericRef) {
    let candidates = control || resume ? tasks.filter((t) => !t.needsVerification) : active;
    if (/出行|路线/u.test(text))
      candidates = candidates.filter(
        (t) => t.workflowId === "trip-planning" || t.workflowId === "task-input",
      );
    else if (/菜单|用餐/u.test(text))
      candidates = candidates.filter((t) => t.workflowId === "meal-planning");
    const uncertain = tasks.some((t) => t.needsVerification);
    if (uncertain && (control || /继续|再跑|重新创建|重做/u.test(text))) {
      add("control.state.reconcile");
      return stop(
        "blocked",
        "这一步的执行结果还没核实，请先从任务卡核查，避免重复执行。",
        "state_unconfirmed",
      );
    }
    if ((control || genericRef || resume) && candidates.length > 1) {
      add(
        control === "pause"
          ? "control.task.pause"
          : control === "cancel" || /取消/u.test(text)
            ? "control.task.cancel"
            : "control.task.resume",
      );
      result.relation = control ?? (/取消/u.test(text) ? "cancel" : "resume");
      return clarify(["taskRef"], "有多项任务，请从任务卡选择要继续、暂停或取消的那一项。");
    }
    if (control && candidates.length === 1) {
      bind(candidates[0]!);
      result.control = control;
      add("control.task." + control);
      result.relation = control;
      result.reason = "task_match";
      if (!visibleIntent) {
        result.decision = "task_control";
        result.reply =
          control === "pause"
            ? "已暂停这项任务，稍后可以从任务卡继续。"
            : "已取消这项待办任务；已保存的日历和记录仍保留。";
      }
      return finish();
    }
    if (control && !candidates.length) {
      add("control.task." + control);
      result.relation = control;
      return clarify(["taskRef"], "没有找到可以处理的对应任务，请先查看最新任务卡。");
    }
    if (resume && candidates.length === 1 && !visibleIntent) {
      bind(candidates[0]!);
      result.decision = "resume_workflow";
      result.relation = "resume";
      result.reason = "task_match";
      add(candidates[0]!.workflowId === "meal-planning" ? "food.menu.plan" : "travel.route.query");
      return finish();
    }
  }
  const domainRequest = result.intents.some(
    (i) =>
      i.startsWith("memory.") ||
      i.startsWith("health.") ||
      i.startsWith("agenda.") ||
      i === "travel.place.around" ||
      i.startsWith("conversation."),
  );
  const matches = active.filter(
    (t) =>
      !result.blockedTools.includes(t.workflowId === "meal-planning" ? "planMeals" : "planRoute") &&
      taskMatches(text, t),
  );
  if (!domainRequest && matches.length === 1 && !/新任务|另外开|另开/u.test(text)) {
    const task = matches[0]!;
    bind(task);
    result.decision = "resume_workflow";
    result.relation = /改|换|不是/u.test(text) ? "correct" : "continue";
    result.reason = "task_match";
    add(task.workflowId === "meal-planning" ? "food.menu.plan" : "travel.route.query");
    return finish();
  }
  if (!domainRequest && matches.length > 1) return clarify(["taskRef"]);
  if (
    result.intents.length === 0 &&
    (/校区|^(?:地铁|公交|步行)[。！!]?$/u.test(text) ||
      (genericRef && !context.conversation?.results?.length))
  )
    return clarify(["requestedService"]);
  if (
    result.intents.includes("food.menu.plan") &&
    menuPeriod !== "day" &&
    !count &&
    !context.results?.some((r) => r.kind === "menu")
  ) {
    if (/启动|进入|开始.{0,8}(?:流程|任务)|流程|规划菜单/u.test(text)) {
      result.decision = "start_workflow";
      result.workflowId = "meal-planning";
      result.missingFields = ["peopleCount"];
      result.reason = "missing_information";
    } else return clarify(["peopleCount"]);
  }
  if (result.intents.includes("travel.route.query")) {
    const mode = explicitMode(text);
    if (mode) result.slots.mode = mode;
    if (/启动|进入|开一个出行任务|流程/u.test(text) && /稍后|待会|没确定|没定|还没/u.test(text)) {
      result.decision = "start_workflow";
      result.workflowId = "trip-planning";
      result.missingFields = ["origin", "mode"];
      result.reason = "missing_information";
    } else if (
      /(?:起点|出发地).{0,8}(?:没|未|等)|从哪里出发.{0,4}(?:没|未)|先问我起点/u.test(text) ||
      (!/从|起点是|到.{0,35}(?:步行|公交|驾车)|站.{0,20}(?:到|去)/u.test(text) &&
        /去.{0,35}(?:公交|步行|地铁)|(?:公交|步行).{0,20}去/u.test(text))
    )
      return clarify(["origin"]);
    else if (/(?:目的地|终点).{0,8}(?:没|未|等)/u.test(text)) return clarify(["destination"]);
    else if (/交通方式.{0,6}(?:没|未)|先问我怎么出行|先确认方式|让我选交通方式/u.test(text))
      return clarify(["mode"]);
  }
  if (result.intents.includes("health.record.create")) {
    const unit =
      /mmHg|毫米汞柱|mmol\/[lL]|毫摩尔每升|mg\/[dD][lL]|毫克每分升|公斤|千克|kg|斤|小时|分钟|\bmin\b|\bh\b|\d+步/u.exec(
        text,
      );
    if (!date && !/现在|刚刚/u.test(text)) return clarify(["dateExpression"]);
    if (!unit)
      return clarify([
        "unit",
        ...(/数值.{0,5}(?:没|等)|具体.{0,5}(?:看秤|补充)/u.test(text) ? ["reading"] : []),
      ]);
    if (/数值.{0,8}(?:没|未|看秤)|读数.{0,6}(?:没|未)/u.test(text)) return clarify(["reading"]);
    if (date) {
      try {
        if (
          resolveDate(date, context.referenceAt, context.timeZone) >
          localDate(context.referenceAt, context.timeZone)
        )
          return stop(
            "blocked",
            "这次测量还没有发生，不能保存为健康读数。如果需要，我可以帮您添加测量提醒。",
            "safety_boundary",
          );
      } catch {
        return clarify(["dateExpression"]);
      }
    }
  }
  if (result.intents.includes("agenda.event.create")) {
    if (/提醒/u.test(text) && !time) return clarify([...(date ? [] : ["dateExpression"]), "time"]);
    if (/早晚|上午下午.{0,5}(?:没|未)|先别猜/u.test(text)) return clarify(["timePeriod"]);
    if (
      /每天|每周/u.test(text) &&
      (/(?:没|未).{0,6}结束日期/u.test(text) ||
        !/(?:到|至).{0,15}(?:\d{1,2}月|\d{4}-\d{2}-)/u.test(text))
    )
      return clarify(["repeatUntil"]);
  }
  if (
    /(?:当前|选中|那条|这条|那个|其中一条).{0,12}(?:改|删|取消)|(?:改|删|取消).{0,12}(?:那条|这条|那个|其中一条)/u.test(
      text,
    ) &&
    !context.selectedResource &&
    !result.intents.some((i) => i.startsWith("memory.preference")) &&
    !context.results?.length &&
    result.intents.length === 0
  )
    return clarify(["resourceRef"]);
  if (result.intents.length === 0) {
    if (/帮我安排一下|给我弄一个|你看着办|明天那个事情/u.test(text))
      return clarify(["requestedService"]);
    if (
      /想.{0,18}去.{0,20}(?:公园|玩|游玩)/u.test(text) &&
      !/(?:只|先).{0,4}聊|不(?:用|要).{0,8}安排/u.test(text)
    ) {
      add("travel.outing.discuss");
      // Let the main Agent distinguish discussing an outing from proposing a plan.
      // A local question here would suppress existing calendar-draft behavior.
      return finish();
    }
    const strongChat =
      (/陪我|聊聊|聊一聊|只想聊|先聊天|我们聊天|想和你分享|听我说|回复短|短一点|只是.{0,8}(?:介绍|分享|随口|转述)|不用.{0,8}(?:保存|建档|推荐|安排|记下)|不(?:要|用).{0,8}(?:查|保存)|不给我安排|讲.{0,20}(?:故事|笑话)|^你好|^早上好|^晚上好|^我来啦/u.test(
        text,
      ) ||
        (healthTopic && !save && !read)) &&
      !requestsAction(text, /查|找|搜索|推荐|安排|添加|保存|记录|规划/u);
    add(strongChat ? "conversation.chat" : "unresolved");
    result.reason = strongChat ? "conversation" : "agent_fallback";
    result.decision = strongChat ? "answer" : "agent_tools";
    result.answerOnly = strongChat;
  } else {
    result.reason = result.reason === "agent_fallback" ? "explicit_request" : result.reason;
  }
  if (
    result.intents.every((i) => i.startsWith("conversation.") || i.startsWith("control.task.")) &&
    result.intents.some((i) => i.startsWith("conversation."))
  ) {
    result.decision = "answer";
    result.answerOnly = true;
  }
  if (result.intents.some((i) => /\.(?:read|sources|inspect)$/u.test(i)))
    result.relation = "inspect";
  if (
    modify &&
    result.relation === "new" &&
    result.intents.some((i) => /\.(?:update|replace)$/u.test(i))
  )
    result.relation = "correct";
  if (modify && result.intents.includes("travel.route.query") && oldResult)
    result.relation = "correct";
  const services = context.capabilities ? new Set(context.capabilities) : undefined;
  const required = result.intents
    .flatMap((i) => INTENT_TOOLS[i] ?? [])
    .map((n) => TOOL_SERVICE[n])
    .filter((s): s is string => Boolean(s));
  const missingService =
    services &&
    required.find(
      (s) =>
        !services.has(s) &&
        !(
          s === "howtocook" &&
          services.has("demo-recipes") &&
          result.intents.every((i) => i === "food.recipe.query")
        ),
    );
  if (
    context.availableTools &&
    result.intents
      .flatMap((i) => INTENT_TOOLS[i] ?? [])
      .some((n) => n.startsWith("amap.") && !context.availableTools!.includes(n))
  )
    return stop(
      "unavailable",
      "当前地图服务没有开放这项查询，暂时无法提供真实结果。",
      "capability_missing",
    );
  if (
    missingService ||
    (context.sessionMode === "temporary" && (result.historyMode || required.includes("database")))
  )
    return stop(
      "unavailable",
      missingService === "amap"
        ? "地图服务目前不可用，暂时查不到实际路线或天气。"
        : missingService === "howtocook"
          ? "真实菜谱服务目前不可用，暂时不能查询实际菜单和做法。"
          : missingService === "usda"
            ? "营养查询服务目前不可用，暂时无法核实营养数据。"
            : "这项记录需要在可保存的会话中处理。请先查看当前会话的保存设置；如果仍无法使用，请稍后再试。",
      "capability_missing",
    );
  return finish();
}
