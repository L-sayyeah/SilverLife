import { WorkflowRunner } from "./runner.ts";
import type { WorkflowDefinition, WorkflowRunnerOptions, WorkflowSnapshot } from "./types.ts";
import type { WorkflowRegistration, WorkflowTurn } from "./registry.ts";
import { jsonClone, type JsonValue } from "../memory/json.ts";
import type { WorkflowCheckpointStore } from "../memory/checkpoint.ts";

export interface WorkflowAdapterOptions<TOutput> extends WorkflowRunnerOptions {
  checkpointStore: WorkflowCheckpointStore;
  description: string;
  renderOutput(output: TOutput): string;
  projectFacts?(output: TOutput): Readonly<Record<string, JsonValue>>;
}

/** 恢复只使用身份和 revision，从 Store 加载经 Schema 校验的业务状态。 */
export function createWorkflowRegistration<TState, TOutput>(
  definition: WorkflowDefinition<TState, TOutput>,
  options: WorkflowAdapterOptions<TOutput>,
): WorkflowRegistration {
  const runner = new WorkflowRunner(definition, options);
  function toTurn(snapshot: WorkflowSnapshot<TState, TOutput>): WorkflowTurn {
    const identity = {
      runId: snapshot.runId,
      taskId: snapshot.taskId,
      revision: snapshot.revision,
    };
    switch (snapshot.status) {
      case "waiting_for_input":
        return {
          ...identity,
          status: "waiting_for_input",
          text: snapshot.prompt ?? "请补充必要信息。",
        };
      case "completed":
        return {
          ...identity,
          status: "completed",
          text: options.renderOutput(snapshot.output as TOutput),
          ...(options.projectFacts
            ? { facts: jsonClone(options.projectFacts(snapshot.output as TOutput)) }
            : {}),
        };
      case "failed":
        return {
          ...identity,
          status: "failed",
          text: snapshot.error?.code.startsWith("WORKFLOW_")
            ? "这次没能完成处理。若刚才涉及保存，请先查看确认卡或记录，避免重复添加。"
            : (snapshot.error?.message ?? "这次没能完成，请稍后再试。"),
        };
      case "cancelled":
        return { ...identity, status: "cancelled", text: "已停止这项任务。" };
      case "running":
        throw new Error("Workflow runner returned a non-terminal invocation");
    }
  }
  return {
    id: definition.id,
    description: options.description,
    async start(input, executionOptions) {
      return toTurn(await runner.run(input, executionOptions));
    },
    async resume(runId, revision, input, executionOptions) {
      return toTurn(await runner.resumeById(runId, revision, input, executionOptions));
    },
    async cancel(runId, revision, executionOptions) {
      return toTurn(await runner.cancel(runId, revision, executionOptions));
    },
    async recover(runId, revision, executionOptions) {
      return toTurn(await runner.recoverById(runId, revision, executionOptions));
    },
  };
}
