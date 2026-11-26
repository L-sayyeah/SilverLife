import Type from "typebox";
import { defineTool } from "./registry.ts";

export interface DemoReminder {
  id: string;
  time: string;
  text: string;
  source: "local_demo";
  scheduled: false;
}

const CreateReminderSchema = Type.Object(
  {
    time: Type.String({ minLength: 1, maxLength: 100, pattern: "\\S" }),
    text: Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" }),
  },
  { additionalProperties: false },
);

export function createDemoReminderTool() {
  const reminders: DemoReminder[] = [];

  const tool = defineTool({
    name: "createReminder",
    description: "演示创建提醒：仅写入本次程序的内存，不会设置系统提醒或发出通知",
    parameters: CreateReminderSchema,
    execute: ({ time, text }) => {
      const reminder: DemoReminder = {
        id: `demo_${reminders.length + 1}`,
        time: time.trim(),
        text: text.trim(),
        source: "local_demo",
        scheduled: false,
      };
      reminders.push(reminder);

      return {
        ...reminder,
        notice: "仅保存在当前程序内存中，不会触发系统提醒或通知。",
      };
    },
  });

  return {
    tool,
    listReminders: (): DemoReminder[] => reminders.map((reminder) => ({ ...reminder })),
  };
}
