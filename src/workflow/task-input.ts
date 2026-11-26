import Type from "typebox";
import { placeChoicePhrase } from "../routing/language.ts";
import type { WorkflowDefinition } from "./types.ts";
import type { BusinessResultStore } from "../domains/results.ts";
import { taskFormArguments } from "../domains/task-form.ts";
import { record } from "../domains/meals/projection.ts";
import type { PlaceCandidate } from "../domains/travel/types.ts";
import type { PlanningOutput } from "./planning.ts";
import { explicitRoute } from "../domains/travel/input.ts";

const stateSchema = Type.Object(
  {
    resultId: Type.String(),
    inputKind: Type.String(),
    args: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false },
);
const outputSchema = Type.Object(
  { text: Type.String(), resultId: Type.Union([Type.String(), Type.Null()]) },
  { additionalProperties: false },
);
/** A persistent input task for forms and direct Agent tool calls that need place selection. */
export function createTaskInputWorkflow(
  results: BusinessResultStore,
): WorkflowDefinition<Type.Static<typeof stateSchema>, PlanningOutput> {
  return {
    id: "task-input",
    initialStep: "collect",
    stateSchema,
    outputSchema,
    createInitialState: (context) => ({
      resultId: context?.inputResultId ?? "",
      inputKind: "",
      args: {},
    }),
    steps: [
      {
        id: "collect",
        async run({ state, input, inputResultId, selection, formSubmission }) {
          const id = state.resultId || inputResultId;
          if (!id)
            return {
              kind: "fail",
              state: { ...state },
              error: {
                code: "INPUT_NOT_FOUND",
                message: "没有找到这次需要补充的内容，请重新发送需求。",
              },
            };
          const result = await results.get(id),
            data = result.data;
          const next = { resultId: id, inputKind: data.kind, args: {} };
          const wait = (prompt: string) => ({
            kind: "wait" as const,
            state: next,
            resumeAt: "collect",
            prompt,
          });
          const direct = explicitRoute(input ?? "");
          if (
            state.inputKind &&
            direct &&
            !selection &&
            (data.kind === "place_choices" ||
              (data.kind === "task_form" && data.target === "planRoute"))
          ) {
            const previous = data.kind === "place_choices" ? data.departure : undefined;
            const args = {
              ...direct,
              dateExpression: direct.dateExpression || previous?.date,
              time: direct.time || previous?.time,
            };
            return {
              kind: "next",
              nextStep: "query",
              state: {
                ...next,
                args: Object.fromEntries(Object.entries(args).filter(([, v]) => v)),
              },
            };
          }
          if (data.kind === "task_form") {
            if (!formSubmission || formSubmission.resultId !== id)
              return wait(
                "请在本条消息的小表格中补充必要信息，点“提交并继续”即可；也可以先处理其他事情。",
              );
            try {
              const { kind: _kind, missing: _missing, ...definition } = data;
              void _kind;
              void _missing;
              return {
                kind: "next",
                nextStep: "query",
                state: { ...next, args: taskFormArguments(definition, formSubmission.values) },
              };
            } catch {
              return wait("还有字段没有填写，或选项已失效。请核对表格后再次提交，没有执行操作。");
            }
          }
          if (data.kind !== "place_choices")
            return {
              kind: "fail",
              state: next,
              error: { code: "INPUT_NOT_FOUND", message: "此结果不需要填写，请直接发送新需求。" },
            };
          const pick = (list: PlaceCandidate[], id: string | undefined) => {
            if (id) return list.find((p) => p.id === id);
            if (list.length === 1) return list[0];
            const phrase = placeChoicePhrase(input ?? "");
            const matches = list.filter(
              (p) => phrase.length >= 2 && (p.name.includes(phrase) || phrase.includes(p.name)),
            );
            return matches.length === 1 ? matches[0] : undefined;
          };
          if (selection && selection.resultId !== id)
            return wait("地点选项已经更新，请使用本条消息中的最新选项。");
          const origin = pick(data.origins, selection?.originId),
            destination = pick(data.destinations, selection?.destinationId);
          if (!origin || !destination)
            return wait(
              "请在本条消息的地点选项中选定校区或入口，也可以直接回复校区名称；选好后我会立即查询路线。",
            );
          return {
            kind: "next",
            nextStep: "query",
            state: {
              ...next,
              args: {
                ...data.request,
                selection: { resultId: id, originId: origin.id, destinationId: destination.id },
              },
            },
          };
        },
      },
      {
        id: "query",
        async run({ state, services, runId, revision }) {
          const data = (await results.get(state.resultId)).data;
          const target = data.kind === "task_form" ? data.target : "planRoute";
          const r = record(
              JSON.parse(
                (
                  await services.tools.execute({
                    id: `${runId}-${revision}`,
                    name: target,
                    argumentsJson: JSON.stringify(state.args),
                  })
                ).content,
              ),
            ),
            d = record(r.data);
          if (
            r.ok !== true &&
            [
              "INVALID_ARGUMENTS",
              "TRIP_DATE_REQUIRED",
              "TRIP_TIME_NEEDS_CLARIFICATION",
              "INVALID_DATE",
              "INVALID_TIME",
            ].includes(String(record(r.error).code))
          )
            return {
              kind: "wait",
              resumeAt: "collect",
              state: { ...state, args: {} },
              prompt: "请看一下表格里的地点、日期和时间，修改后再提交。这一步还没有保存。",
            };
          if (r.ok !== true)
            return {
              kind: "fail",
              state: { ...state },
              error: {
                code: "TASK_QUERY_FAILED",
                message:
                  "这次操作没有完成，未自动重试。请核对信息后重新发起；保存状态不确定时请先查看确认卡。",
              },
            };
          if (d.status === "needs_place_selection" && typeof d.resultId === "string")
            return {
              kind: "wait",
              resumeAt: "collect",
              state: { resultId: d.resultId, inputKind: "place_choices", args: {} },
              prompt: "地点有多个候选，请按名称和地址选择，选好后直接查询路线。",
            };
          return {
            kind: "complete",
            state: { ...state },
            output: {
              text:
                d.status === "pending_confirmation"
                  ? "请核对本条消息中的确认卡，再点击“确认”保存；也可以取消。"
                  : target === "planRoute"
                    ? "路线已查好，请展开本条消息的路线卡查看方案。计划时间已保留；出发前请核实班次。"
                    : "已完成查询，请查看本条消息的结果卡。",
              resultId: typeof d.resultId === "string" ? d.resultId : null,
            },
          };
        },
      },
    ],
  };
}
