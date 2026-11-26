import Type from "typebox";
import { defineTool, ToolExecutionError, type RegisteredTool } from "../registry.ts";
import type { AgendaService } from "../../domains/agenda/service.ts";
import {
  AgendaError,
  AGENDA_WRITES,
  AGENDA_READS,
  type AgendaContext,
  type AgendaResource,
} from "../../domains/agenda/types.ts";
import { resolveDate } from "../../domains/agenda/time.ts";
import { holidayCalendar } from "../../domains/agenda/holidays.ts";
import { HealthInputProperties } from "../../domains/health/types.ts";
import { PROFILE_CATEGORIES } from "../../memory/profile/types.ts";

const string = (max = 200) => Type.String({ minLength: 1, maxLength: max });
function summaries(page: { items: AgendaResource[]; nextCursor: string | null }) {
  return {
    ...page,
    items: page.items.map(({ data, ...item }) => ({
      ...item,
      data:
        "content" in data
          ? {
              ...data,
              content: data.content.slice(0, 240),
              contentTruncated: data.content.length > 240,
            }
          : "description" in data
            ? { ...data, description: "", descriptionOmitted: Boolean(data.description) }
            : data,
    })),
  };
}
const event = {
  title: string(),
  dateExpression: Type.String({
    minLength: 1,
    maxLength: 60,
    description: "保留用户原文的日期短语，如下周日、明天、2026-11-01；不要自行换算相对日期",
  }),
  time: Type.Optional(string(40)),
  endDateExpression: Type.Optional(string(60)),
  endTime: Type.Optional(string(40)),
  timeZone: Type.Optional(string(80)),
  location: Type.Optional(Type.String({ maxLength: 500 })),
  description: Type.Optional(Type.String({ maxLength: 4000 })),
  reminderMinutesBefore: Type.Optional(
    Type.Union([Type.Integer({ minimum: 0, maximum: 10080 }), Type.Null()], {
      description: "用户要求提醒时填写提前分钟数，0为准时，null关闭；没有具体时间须先询问。",
    }),
  ),
  repeatFrequency: Type.Optional(
    Type.Union([Type.Literal("none"), Type.Literal("daily"), Type.Literal("weekly")]),
  ),
  repeatUntil: Type.Optional(string(60)),
};
const note = {
  title: string(),
  content: string(8000),
  kind: Type.Optional(Type.Union([Type.Literal("memo"), Type.Literal("diary")])),
  dateExpression: Type.Optional(string(60)),
};
const identity = {
  id: string(128),
  expectedVersion: Type.Integer({ minimum: 1, maximum: 2147483646 }),
};
const eventIdentity = {
  ...identity,
  scope: Type.Optional(Type.Union([Type.Literal("series"), Type.Literal("occurrence")])),
  occurrenceDate: Type.Optional(string(10)),
};
export const AGENDA_POLICY_RULES = [
  ...AGENDA_READS.map((toolName) => ({ toolName, effect: "read" as const })),
  ...AGENDA_WRITES.map((toolName) => ({ toolName, effect: "write" as const })),
];
export function createAgendaTools(
  service: () => Promise<AgendaService>,
  context: () => AgendaContext,
): RegisteredTool[] {
  const specs: Record<string, Type.TSchema> = {
    createPreference: Type.Object(
      {
        category: Type.Union(PROFILE_CATEGORIES.map((c) => Type.Literal(c))),
        key: Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$" }),
        text: string(2048),
      },
      { additionalProperties: false },
    ),
    updatePreference: Type.Object(
      { ...identity, text: string(2048) },
      { additionalProperties: false },
    ),
    deletePreference: Type.Object(identity, { additionalProperties: false }),
    createHealthRecord: Type.Object(HealthInputProperties, { additionalProperties: false }),
    updateHealthRecord: Type.Object(
      {
        ...Object.fromEntries(
          Object.entries(HealthInputProperties).map(([k, v]) => [k, Type.Optional(v)]),
        ),
        ...identity,
      },
      { additionalProperties: false },
    ),
    deleteHealthRecord: Type.Object(identity, { additionalProperties: false }),
    getAgendaAction: Type.Object({ id: string(128) }, { additionalProperties: false }),
    createCalendarEvent: Type.Object(event, { additionalProperties: false }),
    updateCalendarEvent: Type.Object(
      {
        ...Object.fromEntries(Object.entries(event).map(([k, v]) => [k, Type.Optional(v)])),
        ...eventIdentity,
      },
      { additionalProperties: false },
    ),
    deleteCalendarEvent: Type.Object(eventIdentity, { additionalProperties: false }),
    createNote: Type.Object(note, { additionalProperties: false }),
    updateNote: Type.Object(
      {
        ...Object.fromEntries(Object.entries(note).map(([k, v]) => [k, Type.Optional(v)])),
        ...identity,
      },
      { additionalProperties: false },
    ),
    deleteNote: Type.Object(identity, { additionalProperties: false }),
    listCalendarEvents: Type.Object(
      { from: string(60), to: string(60), cursor: Type.Optional(string(128)) },
      { additionalProperties: false },
    ),
    getCalendarEvent: Type.Object(
      { id: string(128), occurrenceDate: Type.Optional(string(10)) },
      { additionalProperties: false },
    ),
    searchNotes: Type.Object(
      {
        query: Type.Optional(Type.String({ maxLength: 256 })),
        dateExpression: Type.Optional(string(60)),
        cursor: Type.Optional(string(128)),
      },
      { additionalProperties: false },
    ),
    getNote: Type.Object({ id: string(128) }, { additionalProperties: false }),
    getHolidayCalendar: Type.Object(
      { from: string(60), to: string(60) },
      { additionalProperties: false },
    ),
  };
  const descriptions: Record<string, string> = {
    createPreference:
      "仅用户明确要求‘记住’长期偏好时提出确认卡；category为饮食food/交流communication/生活lifestyle/无障碍accessibility/other；key为稳定英文标识，text必须直接摘自当前用户原话。未确认不保存；普通聊天不自动建档。",
    updatePreference:
      "用户明确修改已保存偏好时，先listPreferences查真实id和version，再以expectedVersion提出修改确认卡；text摘自当前用户原话。",
    deletePreference:
      "用户明确要求忘记某条偏好时先listPreferences定位真实id/version，提出删除确认卡。确认后M3遗忘抑制防止自动恢复；原聊天单独管理。",
    createHealthRecord:
      "仅用户主动要求保存健康记录时提出敏感记录确认卡，支持血压/血糖/体重/睡眠/运动；reading保留原读数，unit和dateExpression须有用户依据，未知先简短询问。不得从普通健康聊天自动建档，不推断空腹/餐后，不诊断；确认前不保存。",
    updateHealthRecord:
      "纠正本人已确认健康记录，先查询真实ID和expectedVersion；展示修改前后并等待确认，不覆盖其他记录。",
    deleteHealthRecord:
      "删除本人健康记录，查询真实ID和expectedVersion，确认后删除记录及相关操作卡正文；原聊天单独管理。",
    getAgendaAction:
      "读取本人确认卡的当前状态；确认完成时返回正式记录ID。修改计划前可据此核对，历史待确认结果不代表当前状态。",
    createCalendarEvent:
      "提出计划与持久提醒确认卡；日期保留用户原话，不补造时刻。用户说提醒时用reminderMinutesBefore（准时为0），缺具体时刻先询问；重复daily/weekly必须有repeatUntil（最长一年），未确认不保存。",
    updateCalendarEvent:
      "修改本人计划：查真实ID及版本；重复计划须明确scope=series整组或occurrence单次（附occurrenceDate），卡片确认后生效。reminderMinutesBefore=null关闭提醒。",
    deleteCalendarEvent:
      "删除本人计划及未投递提醒；重复计划须明确scope=series或occurrence和日期，必须经确认卡同意。",
    createNote:
      "提出保存备忘录或日记，给出标题及正文；确认前不保存。kind=diary可关联用户原文日期。",
    updateNote: "修改备忘录或日记，使用真实ID、版本并展示确认卡。",
    deleteNote: "删除备忘录或日记，使用真实ID和版本并请求确认。",
    listCalendarEvents:
      "查询本人某日期范围的计划，from/to可为今天、下周一等日期表达；分页，包含真实ID及版本。",
    getCalendarEvent: "读取本人一条真实计划详情与当前版本。",
    searchNotes: "搜索本人备忘录/日记，可按关键词或dateExpression日期查询，支持分页。",
    getNote: "读取本人一条备忘录/日记详情与版本。",
    getHolidayCalendar:
      "查询中国大陆节假日与调休工作日，返回官方数据来源和年度核实覆盖；不推测未覆盖年份。",
  };
  return Object.entries(specs).map(([name, parameters]) => {
    const write = AGENDA_WRITES.includes(name as (typeof AGENDA_WRITES)[number]);
    const tool = defineTool({
      name,
      description: descriptions[name]!,
      parameters,
      async execute(input, execution) {
        const args = input as Record<string, unknown>;
        try {
          if (write) {
            if (!execution.actionId || !execution.actionVersion)
              throw new AgendaError("ACTION_CONFIRMATION_REQUIRED", 403);
            return await (
              await service()
            ).commitAction(execution.actionId, execution.actionVersion, name, args);
          }
          const c = context();
          if (name === "getHolidayCalendar")
            return holidayCalendar(
              resolveDate(args.from as string, c.referenceAt, c.timeZone),
              resolveDate(args.to as string, c.referenceAt, c.timeZone),
            );
          const s = await service();
          if (name === "getAgendaAction") return s.getAction(args.id as string);
          if (name === "listCalendarEvents")
            return summaries(
              await s.listEvents(
                resolveDate(args.from as string, c.referenceAt, c.timeZone),
                resolveDate(args.to as string, c.referenceAt, c.timeZone),
                args.cursor as string | undefined,
              ),
            );
          if (name === "getCalendarEvent" || name === "getNote")
            return s.getResource(
              name === "getNote" ? "note" : "event",
              args.id as string,
              args.occurrenceDate as string | undefined,
            );
          return summaries(
            await s.searchNotes(
              args.dateExpression
                ? resolveDate(args.dateExpression as string, c.referenceAt, c.timeZone)
                : (args.query as string | undefined),
              args.cursor as string | undefined,
            ),
          );
        } catch (error) {
          if (error instanceof AgendaError)
            throw new ToolExecutionError(
              error.code,
              "日程操作未完成，请核对输入、版本与确认状态。",
            );
          throw error;
        }
      },
    });
    return { ...tool, ...(write ? { deferredConfirmation: true } : {}) };
  });
}
