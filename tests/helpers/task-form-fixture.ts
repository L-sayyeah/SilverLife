import type { TaskForm } from "../../src/domains/task-form.ts";
export const tripForm: TaskForm = {
  title: "补充出行信息",
  reason: "起终点、交通方式和出发时间需要一起确定",
  target: "planRoute",
  fields: [
    { key: "origin", label: "从哪里出发", type: "text", required: true },
    { key: "destination", label: "要去哪里", type: "text", required: true },
    {
      key: "mode",
      label: "交通方式",
      type: "select",
      required: true,
      options: [
        { label: "公交或地铁", value: "transit" },
        { label: "步行", value: "walking" },
        { label: "驾车", value: "driving" },
      ],
    },
    { key: "dateExpression", label: "哪一天", type: "date", required: true },
    { key: "time", label: "出发时间", type: "time", required: false },
  ],
};
export const calendarForm: TaskForm = {
  title: "补充活动安排",
  reason: "日期、时间和地点尚未确定，需要集中填写",
  target: "createCalendarEvent",
  fields: [
    { key: "title", label: "活动内容", type: "text", required: true, value: "去公园散步" },
    { key: "dateExpression", label: "活动日期", type: "date", required: true },
    { key: "time", label: "开始时间", type: "time", required: true },
    { key: "location", label: "活动地点", type: "text", required: true },
    {
      key: "reminderMinutesBefore",
      label: "提前提醒",
      type: "select",
      required: false,
      options: [
        { label: "不设置", value: "" },
        { label: "准时提醒", value: "0" },
        { label: "提前30分钟", value: "30" },
      ],
    },
  ],
};
