/** 每个 Session 独占；仅保存一次 Agent Run 中的启动意图。 */
export class WorkflowHandoff {
  private pendingWorkflowId: string | null = null;
  private inputResultId: string | undefined;

  request(id: string, inputResultId?: string): "queued" | "already_queued" | "conflict" {
    if (this.pendingWorkflowId === id)
      return this.inputResultId === inputResultId ? "already_queued" : "conflict";
    if (this.pendingWorkflowId !== null) return "conflict";
    this.pendingWorkflowId = id;
    this.inputResultId = inputResultId;
    return "queued";
  }

  takeInputResultId(): string | undefined {
    const id = this.inputResultId;
    this.inputResultId = undefined;
    return id;
  }

  take(): string | null {
    const id = this.pendingWorkflowId;
    this.pendingWorkflowId = null;
    return id;
  }

  clear(): void {
    this.pendingWorkflowId = null;
    this.inputResultId = undefined;
  }
}
