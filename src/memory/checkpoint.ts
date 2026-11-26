import Type from "typebox";
import { isDeepStrictEqual } from "node:util";
import { Compile } from "typebox/compile";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";
import type { WorkflowSnapshot } from "../workflow/types.ts";
import { jsonClone } from "./json.ts";

const identifier = Type.String({ minLength: 1, maxLength: 128 });
const counter = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const WorkflowCheckpointSchema = Type.Object(
  {
    workflowId: Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
    sessionId: identifier,
    taskId: identifier,
    parentRunId: Type.Optional(identifier),
    runId: identifier,
    version: Type.Literal(1),
    revision: counter,
    status: Type.Union(
      ["running", "waiting_for_input", "completed", "failed", "cancelled"].map((value) =>
        Type.Literal(value),
      ),
    ),
    stepId: Type.Union([identifier, Type.Null()]),
    executionState: Type.Optional(Type.Union([Type.Literal("ready"), Type.Literal("executing")])),
    state: Type.Unknown(),
    usage: Type.Object(
      {
        steps: counter,
        toolCalls: counter,
        toolResultChars: counter,
        modelCalls: counter,
        modelInputTokens: counter,
        modelOutputChars: counter,
      },
      { additionalProperties: false },
    ),
    startContext: Type.Object(
      {
        sessionId: identifier,
        currentUserInput: Type.String(),
        relevantConversation: Type.Array(
          Type.Object(
            {
              eventId: identifier,
              role: Type.Union([Type.Literal("user"), Type.Literal("assistant")]),
              source: Type.Union(
                ["user", "agent", "workflow", "session"].map((value) => Type.Literal(value)),
              ),
              content: Type.String(),
              workflowId: Type.Optional(Type.String()),
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    prompt: Type.Optional(Type.String()),
    output: Type.Optional(Type.Unknown()),
    error: Type.Optional(
      Type.Object({ code: Type.String(), message: Type.String() }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

export type WorkflowCheckpoint = WorkflowSnapshot<unknown, unknown>;
const envelope = Compile(WorkflowCheckpointSchema);

export function validateCheckpoint(value: unknown): WorkflowCheckpoint {
  const copy = jsonClone(value);
  if (!envelope.Check(copy)) throw new Error("Invalid Workflow Checkpoint schema or version");
  if (copy.startContext.sessionId !== copy.sessionId)
    throw new Error("Checkpoint session mismatch");
  if (copy.status === "waiting_for_input" && (!copy.stepId || !copy.prompt))
    throw new Error("Invalid waiting Checkpoint");
  if (copy.status === "completed" && (!("output" in copy) || copy.stepId !== null))
    throw new Error("Invalid completed Checkpoint");
  if (copy.status === "cancelled" && copy.stepId !== null)
    throw new Error("Invalid cancelled Checkpoint");
  if (copy.status === "failed" && !copy.error) throw new Error("Invalid failed Checkpoint");
  if (copy.status === "running" && !copy.stepId) throw new Error("Invalid running Checkpoint");
  if (copy.status !== "running" && "executionState" in copy)
    throw new Error("Unexpected Checkpoint execution state");
  if (copy.status !== "failed" && "error" in copy) throw new Error("Unexpected Checkpoint error");
  if (copy.status !== "waiting_for_input" && "prompt" in copy)
    throw new Error("Unexpected Checkpoint prompt");
  if (copy.status !== "completed" && "output" in copy)
    throw new Error("Unexpected Checkpoint output");
  return copy as WorkflowCheckpoint;
}

export interface WorkflowCheckpointStore {
  create(snapshot: WorkflowCheckpoint): Promise<void>;
  load(runId: string): Promise<WorkflowCheckpoint | undefined>;
  compareAndSwap(
    runId: string,
    expectedRevision: number,
    nextSnapshot: WorkflowCheckpoint,
  ): Promise<boolean>;
  listWaiting(sessionId: string): Promise<WorkflowCheckpoint[]>;
  listRunning(sessionId: string): Promise<WorkflowCheckpoint[]>;
  setPaused?(runId: string, revision: number, paused: boolean): Promise<boolean>;
  isPaused?(runId: string): Promise<boolean>;
}

/** 单进程内原子 CAS；内容实际以 JSON 字符串保存，不保留闭包或服务引用。 */
export class InMemoryWorkflowCheckpointStore implements WorkflowCheckpointStore {
  private readonly records = new Map<string, string>();
  private readonly paused = new Set<string>();

  async isPaused(runId: string) {
    return this.paused.has(runId);
  }
  async setPaused(runId: string, revision: number, paused: boolean) {
    const s = await this.load(runId);
    if (
      !s ||
      s.revision !== revision ||
      !(
        s.status === "waiting_for_input" ||
        (s.status === "running" && s.executionState === "ready")
      )
    )
      return false;
    if (paused) this.paused.add(runId);
    else this.paused.delete(runId);
    return true;
  }

  async create(snapshot: WorkflowCheckpoint): Promise<void> {
    const data = this.serialize(snapshot);
    if (this.records.has(snapshot.runId)) throw new Error("Workflow run already exists");
    this.records.set(snapshot.runId, data);
  }

  async load(runId: string): Promise<WorkflowCheckpoint | undefined> {
    const data = this.records.get(runId);
    return data === undefined ? undefined : validateCheckpoint(JSON.parse(data));
  }

  async compareAndSwap(
    runId: string,
    expectedRevision: number,
    nextSnapshot: WorkflowCheckpoint,
  ): Promise<boolean> {
    const data = this.serialize(nextSnapshot);
    const previous = this.records.get(runId);
    if (!previous) return false;
    const current = validateCheckpoint(JSON.parse(previous));
    if (current.revision !== expectedRevision || nextSnapshot.revision !== expectedRevision + 1)
      return false;
    if (
      nextSnapshot.runId !== runId ||
      nextSnapshot.workflowId !== current.workflowId ||
      nextSnapshot.sessionId !== current.sessionId ||
      nextSnapshot.taskId !== current.taskId
    )
      return false;
    if (
      nextSnapshot.parentRunId !== current.parentRunId ||
      !isDeepStrictEqual(nextSnapshot.startContext, current.startContext)
    )
      return false;
    if (current.status !== "running" && current.status !== "waiting_for_input") return false;
    if (
      (Object.keys(current.usage) as Array<keyof typeof current.usage>).some(
        (key) => nextSnapshot.usage[key] < current.usage[key],
      )
    )
      return false;
    if (
      current.status === "waiting_for_input" &&
      nextSnapshot.status !== "running" &&
      nextSnapshot.status !== "cancelled"
    )
      return false;
    // 本方法从读取到写入不 await，因此单进程内比较和更新不会被其他恢复请求插入。
    this.records.set(runId, data);
    return true;
  }

  async listWaiting(sessionId: string): Promise<WorkflowCheckpoint[]> {
    return [...this.records.values()]
      .map((data) => validateCheckpoint(JSON.parse(data)))
      .filter(
        (snapshot) => snapshot.sessionId === sessionId && snapshot.status === "waiting_for_input",
      );
  }

  private serialize(snapshot: WorkflowCheckpoint): string {
    const data = JSON.stringify(validateCheckpoint(snapshot));
    if (Buffer.byteLength(data, "utf8") > DEFAULT_CONTENT_LIMITS.workflowCheckpointBytes)
      throw new Error(
        `Workflow Checkpoint exceeds ${DEFAULT_CONTENT_LIMITS.workflowCheckpointBytes} bytes`,
      );
    return data;
  }

  async listRunning(sessionId: string): Promise<WorkflowCheckpoint[]> {
    return [...this.records.values()]
      .map((data) => validateCheckpoint(JSON.parse(data)))
      .filter((snapshot) => snapshot.sessionId === sessionId && snapshot.status === "running");
  }
}
