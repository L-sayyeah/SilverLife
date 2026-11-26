import Type from "typebox";
import { Compile } from "typebox/compile";

const text = (max = 200) => Type.String({ minLength: 1, maxLength: max });
export const TaskFormSchema = Type.Object(
  {
    title: text(60),
    reason: text(200),
    target: Type.Union([
      Type.Literal("planRoute"),
      Type.Literal("planMeals"),
      Type.Literal("createCalendarEvent"),
      Type.Literal("createNote"),
    ]),
    fields: Type.Array(
      Type.Object(
        {
          key: text(40),
          label: text(40),
          type: Type.Union([
            Type.Literal("text"),
            Type.Literal("date"),
            Type.Literal("time"),
            Type.Literal("select"),
            Type.Literal("number"),
          ]),
          required: Type.Boolean(),
          value: Type.Optional(Type.String({ maxLength: 2000 })),
          options: Type.Optional(
            Type.Array(
              Type.Object(
                { label: text(60), value: Type.String({ maxLength: 2000 }) },
                { additionalProperties: false },
              ),
              { minItems: 2, maxItems: 6 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
      { minItems: 2, maxItems: 5 },
    ),
  },
  { additionalProperties: false },
);
export type TaskForm = Type.Static<typeof TaskFormSchema>;
export interface TaskFormResult extends TaskForm {
  kind: "task_form";
  missing: string[];
}
export const FormSubmissionSchema = Type.Object(
  {
    resultId: text(128),
    values: Type.Record(
      Type.String({ pattern: "^[A-Za-z][A-Za-z0-9]{0,39}$" }),
      Type.String({ maxLength: 2000 }),
      { maxProperties: 5, additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type FormSubmission = Type.Static<typeof FormSubmissionSchema>;
const validator = Compile(TaskFormSchema);
const keys: Record<TaskForm["target"], string[]> = {
  planRoute: ["origin", "destination", "mode", "city", "dateExpression", "time"],
  planMeals: ["peopleCount", "allergies", "avoidItems"],
  createCalendarEvent: [
    "title",
    "dateExpression",
    "time",
    "location",
    "description",
    "reminderMinutesBefore",
  ],
  createNote: ["title", "content", "kind", "dateExpression"],
};
/** Model-defined labels and choices, with a closed set of application actions and fields. */
export function validateTaskForm(value: unknown): TaskForm {
  if (!validator.Check(value)) throw new Error("INVALID_TASK_FORM");
  const form = value as TaskForm,
    seen = new Set<string>();
  for (const f of form.fields) {
    if (!keys[form.target].includes(f.key) || seen.has(f.key))
      throw new Error("INVALID_FORM_FIELD");
    seen.add(f.key);
    const enums: Record<string, string[]> = {
      mode: ["walking", "driving", "transit"],
      kind: ["memo", "diary"],
    };
    if (
      enums[f.key] &&
      (f.type !== "select" || f.options?.some((o) => !enums[f.key]!.includes(o.value)))
    )
      throw new Error("INVALID_FORM_ENUM");
    if (
      (f.type === "select") !== Boolean(f.options) ||
      (f.options &&
        (new Set(f.options.map((o) => o.value)).size !== f.options.length ||
          (f.value !== undefined && !f.options.some((o) => o.value === f.value))))
    )
      throw new Error("INVALID_FORM_OPTIONS");
  }
  const required: Record<TaskForm["target"], string[]> = {
    planRoute: ["origin", "destination", "mode"],
    planMeals: ["peopleCount"],
    createCalendarEvent: ["title", "dateExpression"],
    createNote: ["title", "content"],
  };
  if (required[form.target].some((k) => !form.fields.some((f) => f.key === k && f.required)))
    throw new Error("MISSING_FORM_FIELD");
  return structuredClone(form);
}
export function needsTaskForm(form: TaskForm): boolean {
  const unresolved = form.fields.filter((f) => f.required && !f.value);
  return (
    unresolved.length >= 3 ||
    (unresolved.length >= 2 && unresolved.some((f) => f.type === "select"))
  );
}
export function taskFormArguments(
  form: TaskForm,
  values: Record<string, string>,
): Record<string, unknown> {
  validateTaskForm(form);
  if (Object.keys(values).some((k) => !form.fields.some((f) => f.key === k)))
    throw new Error("UNKNOWN_FORM_VALUE");
  const args: Record<string, unknown> = {};
  for (const f of form.fields) {
    const v = (values[f.key] ?? f.value ?? "").trim();
    if (!v && f.required) throw new Error(`FORM_VALUE_REQUIRED:${f.key}`);
    if (!v) continue;
    if (f.options && !f.options.some((o) => o.value === v)) throw new Error("INVALID_FORM_CHOICE");
    if (f.key === "peopleCount" || f.key === "reminderMinutesBefore") {
      if (!/^\d+$/u.test(v)) throw new Error("INVALID_FORM_NUMBER");
      args[f.key] = Number(v);
    } else if (f.key === "allergies" || f.key === "avoidItems")
      args[f.key] =
        v === "无"
          ? []
          : v
              .split(/[,，、\n]/u)
              .map((x) => x.trim())
              .filter(Boolean);
    else args[f.key] = v;
  }
  if (form.target === "planMeals") {
    args.allergies ??= [];
    args.avoidItems ??= [];
  }
  return args;
}
