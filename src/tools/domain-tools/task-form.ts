import { defineTool, ToolExecutionError } from "../registry.ts";
import { TaskFormSchema, needsTaskForm, validateTaskForm } from "../../domains/task-form.ts";
import type { BusinessData } from "../../domains/results.ts";

export function createTaskFormTool(
  publish: (data: BusinessData) => Promise<Record<string, unknown>>,
) {
  return defineTool({
    name: "requestTaskForm",
    description:
      "仅复杂任务需要集中补充信息时，生成消息内的简短表单，通常4–5项、最多5项。你定义标题、字段标签、已知值和选项，target只能是planRoute/planMeals/createCalendarEvent/createNote。不生成HTML。至少3项必要信息缺失，或至少2项缺失且包含相关选项时使用；目的明确/信息完整直接调用工具，仅缺一项就简短询问，不发整张表单。单个校区消歧交给planRoute的真实地点选项，不编造POI。计划有日期用日历，无日期的备忘用createNote；表单提交不代表同意写入，保存仍需原确认卡。不要为了查询路线反复询问可选的提醒、交通偏好。表单发出后停止重复追问，等待用户提交。",
    parameters: TaskFormSchema,
    async execute(args) {
      try {
        const form = validateTaskForm(args);
        if (!needsTaskForm(form))
          return {
            status: "simple_request",
            message: "当前任务无需整张表单，请直接处理已明确的信息，最多简短询问一项必要信息。",
          };
        return {
          status: "waiting_for_input",
          ...(await publish({ ...form, kind: "task_form", missing: [] })),
        };
      } catch {
        throw new ToolExecutionError(
          "INVALID_TASK_FORM",
          "表单字段或选项不符合要求，请简化后重试。",
        );
      }
    },
  });
}
