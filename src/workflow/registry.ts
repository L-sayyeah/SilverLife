import type { WorkflowExecutionOptions } from "./trace.ts";
import {
  InMemoryWorkflowCheckpointStore,
  type WorkflowCheckpointStore,
} from "../memory/checkpoint.ts";
import type { JsonValue } from "../memory/json.ts";

export type WorkflowOptions = WorkflowExecutionOptions;

export interface WorkflowTurn {
  readonly status: "waiting_for_input" | "completed" | "failed" | "cancelled";
  readonly text: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly revision: number;
  readonly facts?: Readonly<Record<string, JsonValue>>;
}

export interface WorkflowRegistration {
  readonly id: string;
  readonly description: string;
  start(input: string, options?: WorkflowOptions): Promise<WorkflowTurn>;
  resume(
    runId: string,
    expectedRevision: number,
    input: string,
    options?: WorkflowOptions,
  ): Promise<WorkflowTurn>;
  cancel(runId: string, expectedRevision: number, options?: WorkflowOptions): Promise<WorkflowTurn>;
  recover?(
    runId: string,
    expectedRevision: number,
    options?: WorkflowOptions,
  ): Promise<WorkflowTurn>;
}

export class WorkflowRegistry {
  private readonly entries = new Map<string, WorkflowRegistration>();

  constructor(
    readonly checkpoints: WorkflowCheckpointStore = new InMemoryWorkflowCheckpointStore(),
  ) {}

  register(entry: WorkflowRegistration): void {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id) || entry.id.length > 64) {
      throw new Error(`Invalid Workflow ID: ${entry.id}`);
    }
    if (!entry.description.trim()) {
      throw new Error("Workflow description is required");
    }
    if (this.entries.has(entry.id)) {
      throw new Error(`Duplicate Workflow: ${entry.id}`);
    }
    this.entries.set(entry.id, {
      id: entry.id,
      description: entry.description.trim(),
      start: (input, options) => entry.start(input, options),
      resume: (runId, revision, input, options) => entry.resume(runId, revision, input, options),
      cancel: (runId, revision, options) => entry.cancel(runId, revision, options),
      ...(entry.recover
        ? {
            recover: (runId: string, revision: number, options?: WorkflowOptions) =>
              entry.recover!(runId, revision, options),
          }
        : {}),
    });
  }

  get(id: string): WorkflowRegistration | undefined {
    return this.entries.get(id);
  }

  list(): Array<{ id: string; description: string }> {
    return [...this.entries.values()].map(({ id, description }) => ({ id, description }));
  }
}
