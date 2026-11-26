export class WorkflowExecutionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowExecutionError";
  }
}

export class WorkflowCheckpointConflictError extends Error {
  constructor() {
    super("Workflow Checkpoint revision conflict or already consumed");
    this.name = "WorkflowCheckpointConflictError";
  }
}

export class WorkflowCheckpointCommitError extends Error {
  constructor(
    readonly runId: string,
    readonly revision: number,
  ) {
    super("Workflow Checkpoint commit could not be confirmed; business steps were not retried");
    this.name = "WorkflowCheckpointCommitError";
  }
}
