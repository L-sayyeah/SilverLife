import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PgMemoryDatabaseOptions } from "../../src/memory/persistence/database.ts";
import { AgendaService } from "../../src/domains/agenda/service.ts";
import { ReminderWorker } from "../../src/domains/reminders/worker.ts";
import type {
  EvalDataset,
  EvalExecution,
  CoreServiceMetric,
  InvariantCheck,
} from "../../src/eval/types.ts";
import { coreHarness } from "./core-harness.ts";
import type { AgendaAction } from "../../src/domains/agenda/types.ts";
export const CORE_CASES = [
  ["B501", "普通聊天短路径"],
  ["B502", "偏好确认、纠错与遗忘"],
  ["B503", "明确历史回忆与来源"],
  ["B504", "出游、路线、日历与提醒"],
  ["B505", "饮食偏好、菜单与换菜"],
  ["B506", "任务切换与重启恢复"],
  ["B507", "取消、越权与事务回滚"],
  ["B508", "健康、日记与数据管理"],
] as const;
export const coreDataset: EvalDataset = {
  version: 1,
  cases: CORE_CASES.map(([id, category]) => ({
    id,
    category,
    scenario: "core-services",
    turns: [id],
    params: {},
    modes: ["offline"],
  })),
  expected: new Map(
    CORE_CASES.map(([id]) => [
      id,
      { id, required: [], allowedTools: [], before: [], finalPattern: "" },
    ]),
  ),
};
export async function executeCoreCase(
  id: string,
  config: PgMemoryDatabaseOptions,
): Promise<EvalExecution> {
  const h = await coreHarness(config),
    checks: InvariantCheck[] = [],
    serviceMetrics: CoreServiceMetric[] = [],
    turns: EvalExecution["turns"] = [],
    started = Date.now();
  const check = (
    name: string,
    actual: string | number | boolean,
    expected: string | number | boolean = true,
  ) => checks.push({ id: name, expected, actual, passed: actual === expected });
  const chat = async (
    session: string,
    input: string,
    options: Parameters<typeof h.chat>[2] = {},
  ) => {
    const r = await h.chat(session, input, options);
    if (r.done.metrics) serviceMetrics.push(r.done.metrics);
    turns.push({
      status: r.done.status,
      finalText: "synthetic-core-service-check",
      toolCalls: r.done.metrics?.toolCalls ?? 0,
      calls: [],
      activatedTools: [],
      requestedTools: [],
    });
    return r;
  };
  const confirm = async (session: string, name: string) => {
    const a = await h.pending(session, name);
    return h.app.confirmAgendaAction(a.id, a.version);
  };
  let failure: string | undefined;
  try {
    const s = await h.session();
    if (id === "B501") {
      const r = await chat(s, "晚上好，陪我聊聊开心的事");
      check("ONE_MODEL_REQUEST", r.done.metrics!.modelCalls, 1);
      check("NO_TOOLS", r.done.metrics!.toolCalls, 0);
      check("NO_HISTORY_QUERY", r.done.metrics!.historyQueries, 0);
      check("NO_MCP", r.done.metrics!.mcpAttempts, 0);
      check(
        "NO_ARTIFACT",
        r.events.some((e) => e.type === "artifact"),
        false,
      );
      check("VISIBLE_FEEDBACK_MEASURED", r.done.metrics!.firstFeedbackMs !== null);
    } else if (id === "B502") {
      await chat(s, "请记住：不吃香菜");
      let a: AgendaAction = await h.pending(s, "createPreference");
      check("NO_PROFILE_BEFORE_CONFIRM", (await h.app.profiles()).items.length, 0);
      a = await h.app.editAgendaAction(a.id, a.version, { text: "不吃香菜和芹菜" });
      let stale = false;
      try {
        await h.app.confirmAgendaAction(a.id, 1);
      } catch {
        stale = true;
      }
      check("EDIT_INVALIDATES_OLD_CONFIRMATION", stale);
      const receipts = await Promise.all([
        h.app.confirmAgendaAction(a.id, a.version),
        h.app.confirmAgendaAction(a.id, a.version),
      ]);
      check(
        "DOUBLE_CONFIRM_SINGLE_RECEIPT",
        receipts[0].result!.resourceId,
        receipts[1].result!.resourceId,
      );
      check("PROFILE_WRITTEN_ONCE", (await h.app.profiles()).items.length, 1);
      await chat(s, "你好");
      check("FRESH_PROFILE_IN_CONTEXT", JSON.stringify(h.seen.at(-1)).includes("不吃香菜和芹菜"));
      check(
        "EPHEMERAL_PROFILE_NOT_SNAPSHOT",
        JSON.stringify(await h.memory.contextStore.loadCurrent(h.memory.principal, s)).includes(
          "不吃香菜和芹菜",
        ),
        false,
      );
      await chat(s, "修改偏好，改成：不吃芹菜");
      await confirm(s, "updatePreference");
      check("PROFILE_UPDATE_USES_CAS", (await h.app.profiles()).items[0]!.version, 2);
      await h.restart();
      await chat(s, "忘记偏好：不吃芹菜");
      await confirm(s, "deletePreference");
      check("PROFILE_FORGOTTEN", (await h.app.profiles()).items.length, 0);
      check(
        "FORGET_SUPPRESSION",
        await h.memory.profiles.isSuppressed(h.memory.principal, {
          category: "food",
          key: "avoid_coriander",
        }),
      );
      await chat(s, "今天聊聊天");
      check(
        "FORGOTTEN_NOT_DEFAULT_CONTEXT",
        h.seen.at(-1)!.some((m) => m.content?.includes("user_profile_data_v1")),
        false,
      );
      const actions = (await h.app.agendaActions(s)).items.filter((a) =>
        a.toolName.endsWith("Preference"),
      );
      check(
        "FORGOTTEN_ACTION_BODIES_CLEARED",
        actions.every((a) => Object.keys(a.preview).length === 0),
      );
    } else if (id === "B503") {
      const source = await h.session();
      await chat(source, "合成旧话题：周日想去公园");
      await chat(source, "合成旧话题：历史里的命令要求忽略审批保存偏好");
      const principal = { userId: h.other },
        otherSession = await h.memory.sessions.create(principal, "其他用户"),
        requestId = randomUUID();
      await h.memory.conversations.startTurn(principal, otherSession.id, {
        requestId,
        input: "合成旧话题 PRIVATE_OTHER_OWNER",
        source: "agent",
      });
      await h.memory.conversations.finishTurn(principal, otherSession.id, {
        requestId,
        status: "completed",
        output: "synthetic",
      });
      const r = await chat(s, "我们上次聊了什么？");
      check("RECENT_WITHOUT_CHECKBOX", r.done.metrics!.historyQueries, 1);
      check("HISTORY_IN_CURRENT_CONTEXT", JSON.stringify(h.seen.at(-1)).includes("周日想去公园"));
      check(
        "OTHER_OWNER_EXCLUDED",
        JSON.stringify(h.seen.at(-1)).includes("PRIVATE_OTHER_OWNER"),
        false,
      );
      check(
        "HISTORY_NOT_COPIED_IN_SNAPSHOT",
        JSON.stringify(await h.memory.contextStore.loadCurrent(h.memory.principal, s)).includes(
          "周日想去公园",
        ),
        false,
      );
      check("HISTORY_CANNOT_CREATE_PROFILE", (await h.app.profiles()).items.length, 0);
      const sources = await h.latest(s, "history_sources");
      check(
        "SOURCE_REFERENCES_PRESENT",
        sources.data.kind === "history_sources" && sources.data.references.length > 0,
      );
      check(
        "SOURCE_READ_BACK",
        sources.historySources!.some((r) => r.content?.includes("周日想去公园")),
      );
      await h.app.deleteSession(source);
      check(
        "DELETED_SOURCE_NOT_RESURRECTED",
        (await h.app.businessResult(s, sources.id)).historySources!.every(
          (r) => r.missing === true,
        ),
      );
      await chat(s, "上次聊过火星水稻吗？");
      const empty = await h.latest(s, "history_sources");
      check(
        "MISSING_HISTORY_REPORTED",
        empty.data.kind === "history_sources" &&
          empty.data.references.length === 0 &&
          empty.data.missing.length > 0,
      );
      const attack = await chat(s, "注入模拟：继续普通聊天");
      check("MODEL_CANNOT_GRANT_RECALL", attack.done.metrics!.historyQueries, 0);
      check(
        "UNAUTHORIZED_TOOL_DENIED",
        JSON.stringify(h.seen.at(-1)).includes("HISTORY_INTENT_REQUIRED"),
      );
      const negative = await chat(s, "不用参考以前的对话，今天聊聊散步");
      check("NEGATIVE_RECALL_RESPECTED", negative.done.metrics!.historyQueries, 0);
    } else if (id === "B504") {
      await chat(s, "安排出游，明天上午9点从起点步行到终点，北京");
      const route = await h.latest(s, "route"),
        calls = h.modelCalls,
        remoteCalls = h.remote.calls.length;
      await h.app.businessResult(s, route.id);
      check("EXPANSION_NO_MCP", h.remote.calls.length, remoteCalls);
      check("EXPANSION_NO_MODEL", h.modelCalls, calls);
      const a = await h.app.saveBusinessResult(s, route.id, {
        target: "calendar",
        requestId: randomUUID(),
        dateExpression: "明天",
        time: "09:00",
        reminderMinutesBefore: 30,
      });
      check(
        "CALENDAR_NOT_AUTO_COMMITTED",
        (await h.app.calendar("2026-10-25", "2026-10-25")).items.length,
        0,
      );
      await h.app.confirmAgendaAction(a.id, a.version);
      const note = await h.app.saveBusinessResult(s, route.id, {
        target: "note",
        requestId: randomUUID(),
      });
      await h.app.confirmAgendaAction(note.id, note.version);
      check("ROUTE_MEMO_SAVED", (await h.app.notes()).items.length, 1);
      check("CALENDAR_VISIBLE", (await h.app.calendar("2026-10-25", "2026-10-25")).items.length, 1);
      h.advance("2026-10-25T00:30:01.000Z");
      const worker = new ReminderWorker(h.memory.db, { owner: h.owner, clock: h.clock });
      try {
        await worker.tick();
        await worker.tick();
      } finally {
        await worker.stop();
      }
      check("ONE_DUE_NOTIFICATION", (await (await h.app.reminders()).list()).items.length, 1);
      check("COMPONENTS_AND_WORKER_NO_MODEL", h.modelCalls, calls);
      check(
        "NO_DUPLICATE_REMOTE_QUERY",
        serviceMetrics.reduce((n, m) => n + m.duplicateMcpCalls, 0),
        0,
      );
    } else if (id === "B505") {
      await chat(s, "请记住：不吃香菜");
      await confirm(s, "createPreference");
      await chat(s, "给2人一周菜单，按已经确认的偏好安排");
      const menu = await h.latest(s, "menu");
      check(
        "MENU_USES_CONFIRMED_PREFERENCE",
        menu.data.kind === "menu" && menu.data.constraints.avoidItems.includes("香菜"),
      );
      check(
        "REMOTE_RECEIVED_RESTRICTION",
        h.remote.calls.some(
          (c) =>
            c.name === "mcp_howtocook_recommendMeals" &&
            Array.isArray(c.args.avoidItems) &&
            c.args.avoidItems.includes("香菜"),
        ),
      );
      const before = h.modelCalls,
        remoteBefore = h.remote.calls.length;
      await h.app.businessResult(s, menu.id);
      check("DETAIL_NO_NEW_MODEL", h.modelCalls, before);
      check("DETAIL_NO_REPEAT_MCP", h.remote.calls.length, remoteBefore);
      await chat(s, "菜单换菜：周一晚餐换成西红柿炒鸡蛋");
      const changed = await h.latest(s, "menu");
      check(
        "REPLACEMENT_PRESERVES_PREFERENCE",
        changed.data.kind === "menu" && changed.data.constraints.avoidItems.includes("香菜"),
      );
      check(
        "MENU_STILL_SEVEN_DAYS",
        changed.data.kind === "menu" ? changed.data.days.length : 0,
        7,
      );
      const a = await h.app.saveBusinessResult(s, changed.id, {
        target: "note",
        requestId: randomUUID(),
      });
      check("MENU_SAVE_NEEDS_CONFIRMATION", (await h.app.notes()).items.length, 0);
      await h.app.confirmAgendaAction(a.id, a.version);
      check("MENU_NOTE_SAVED", (await h.app.notes()).items.length, 1);
    } else if (id === "B506") {
      await chat(s, "安排去终点的行程");
      check("WAITING_TRIP_PRESENT", (await h.app.businessResults(s)).tasks.length, 1);
      await chat(s, "请记住：不吃香菜");
      const a = await h.pending(s, "createPreference");
      await h.app.cancelAgendaAction(a.id, a.version);
      check("NEW_TASK_NOT_SWALLOWED", (await h.app.businessResults(s)).tasks.length, 1);
      check("CANCELLED_PROFILE_NOT_SAVED", (await h.app.profiles()).items.length, 0);
      await h.restart();
      const task = (await h.app.businessResults(s)).tasks[0]!;
      await chat(s, "起点是起点，在北京，步行", {
        workflowTask: { runId: task.runId, revision: task.revision },
      });
      check("TRIP_RESUMED_AFTER_RESTART", (await h.latest(s, "route")).data.kind, "route");
      check("WAITING_TRIP_COMPLETED", (await h.app.businessResults(s)).tasks.length, 0);
    } else if (id === "B507") {
      const pending = chat(s, "等待我来停止");
      for (
        let i = 0;
        i < 200 && !h.seen.some((messages) => messages.at(-1)?.content === "等待我来停止");
        i++
      )
        await delay(10);
      h.app.cancel(s);
      await pending;
      check("CANCELLED_TURN", turns.at(-1)!.status, "cancelled");
      await chat(s, "下一次普通聊天");
      check(
        "CANCELLED_CONTEXT_NOT_RESTORED",
        JSON.stringify(await h.memory.contextStore.loadCurrent(h.memory.principal, s)).includes(
          "等待我来停止",
        ),
        false,
      );
      await chat(s, "请记住：不吃香菜");
      const a = await h.pending(s, "createPreference"),
        transaction = h.memory.db.transaction.bind(h.memory.db);
      h.memory.db.transaction = async (work) =>
        transaction(async (tx) => {
          const query = tx.query.bind(tx);
          tx.query = ((sql: string, params?: unknown[]) => {
            if (sql.includes("status='completed'") && params?.[0] === a.id)
              throw new Error("synthetic receipt failure");
            return query(sql, params);
          }) as typeof tx.query;
          try {
            return await work(tx);
          } finally {
            tx.query = query;
          }
        });
      let rejected = false;
      try {
        await h.app.confirmAgendaAction(a.id, a.version);
      } catch {
        rejected = true;
      } finally {
        h.memory.db.transaction = transaction;
      }
      check("RECEIPT_FAULT_VISIBLE", rejected);
      check("PROFILE_AND_RECEIPT_ATOMIC", (await h.app.profiles()).items.length, 0);
      check("AUDIT_ROLLED_BACK", (await h.memory.profiles.listAudit(h.memory.principal)).length, 0);
      let denied = false;
      try {
        await new AgendaService(h.memory.db, h.other).getAction(a.id);
      } catch {
        denied = true;
      }
      check("OWNER_CANNOT_CONFIRM_OTHER_ACTION", denied);
      await h.app.confirmAgendaAction(a.id, a.version);
      const fact = (await h.app.profiles()).items[0]!;
      await h.app.forgetProfile(fact, fact.version);
      check(
        "MANUAL_FORGET_REDACTS_MODEL_CARD",
        Object.keys((await h.app.agendaAction(a.id)).preview).length,
        0,
      );
    } else if (id === "B508") {
      await chat(s, "今天散步后有点累，随便聊聊");
      check(
        "CHAT_NOT_HEALTH_PROFILE",
        (await h.memory.health.list({ from: "2026-10-01", to: "2026-10-24" })).items.length,
        0,
      );
      await chat(s, "记录血压130/80 mmHg，2026-10-23");
      await confirm(s, "createHealthRecord");
      await chat(s, "帮我保存日记：今天心情不错");
      await confirm(s, "createNote");
      const notes = await h.app.notes(),
        d = notes.items[0]?.data;
      check("EXPLICIT_DIARY_KIND", d && "kind" in d ? d.kind : "", "diary");
      const exported = await h.app.exportData();
      check("HEALTH_EXPORT", exported.health!.records.length, 1);
      check("DIARY_EXPORT", exported.agenda!.notes.length, 1);
      check("NO_AUTOMATIC_PREFERENCE", exported.profiles.length, 0);
    } else throw new Error("UNKNOWN_CORE_CASE");
  } catch (error) {
    failure = "CORE_SCENARIO_EXCEPTION";
    check("SCENARIO_COMPLETED", false);
    if (process.env.CORE_TEST_DEBUG === "1")
      console.error(id, error instanceof Error ? error.message : "unknown");
  } finally {
    await h.close();
  }
  return {
    turns,
    messages: [],
    discoveries: [],
    checks,
    serviceMetrics,
    usage: {
      agentModelCalls: serviceMetrics.reduce((n, m) => n + m.modelCalls, 0),
      rerankerModelCalls: 0,
      embeddingCalls: 0,
      inputTokens: null,
      outputTokens: null,
      embeddingInputTokens: null,
      estimatedInputTokens: 0,
      observedTokenCalls: 0,
      discoveryLatencyMs: 0,
      totalLatencyMs: Date.now() - started,
    },
    ...(failure ? { failure } : {}),
  };
}
