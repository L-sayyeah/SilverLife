import type { PgMemoryDatabase } from "./persistence/database.ts";
import {
  InMemoryWorkflowCheckpointStore,
  validateCheckpoint,
  type WorkflowCheckpoint,
  type WorkflowCheckpointStore,
} from "./checkpoint.ts";
import { assertIdentity } from "./persistence/types.ts";

/** Owner and session are bound by the application, never accepted from model state. */
export class PgWorkflowCheckpointStore implements WorkflowCheckpointStore {
  constructor(
    private readonly db: PgMemoryDatabase,
    private readonly owner: string,
    private readonly session: string,
  ) {
    assertIdentity(owner, "USER_ID");
    assertIdentity(session, "SESSION_ID");
  }
  async create(snapshot: WorkflowCheckpoint): Promise<void> {
    // Reuse the envelope, byte budget and transition rules of the in-memory implementation.
    const check = new InMemoryWorkflowCheckpointStore();
    await check.create(snapshot);
    if (snapshot.sessionId !== this.session) throw new Error("Checkpoint session mismatch");
    const r = await this.db.query(
      `INSERT INTO workflow_checkpoints(run_id,user_id,session_id,revision,snapshot)
      SELECT $1,$2,$3,$4,$5 FROM sessions WHERE id=$3 AND user_id=$2 AND status='active'`,
      [snapshot.runId, this.owner, this.session, snapshot.revision, JSON.stringify(snapshot)],
    );
    if (r.rowCount !== 1) throw new Error("Checkpoint session unavailable");
  }
  async load(runId: string): Promise<WorkflowCheckpoint | undefined> {
    const r = await this.db.query<{ snapshot: unknown }>(
      "SELECT snapshot FROM workflow_checkpoints WHERE run_id=$1 AND user_id=$2 AND session_id=$3",
      [runId, this.owner, this.session],
    );
    return r.rows[0] ? validateCheckpoint(r.rows[0].snapshot) : undefined;
  }
  async compareAndSwap(
    runId: string,
    revision: number,
    next: WorkflowCheckpoint,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const r = await tx.query<{ snapshot: unknown }>(
        "SELECT snapshot FROM workflow_checkpoints WHERE run_id=$1 AND user_id=$2 AND session_id=$3 FOR UPDATE",
        [runId, this.owner, this.session],
      );
      if (!r.rows[0]) return false;
      const check = new InMemoryWorkflowCheckpointStore();
      await check.create(validateCheckpoint(r.rows[0].snapshot));
      if (!(await check.compareAndSwap(runId, revision, next))) return false;
      await tx.query(
        "UPDATE workflow_checkpoints SET revision=$4,snapshot=$5,updated_at=now() WHERE run_id=$1 AND user_id=$2 AND session_id=$3",
        [runId, this.owner, this.session, next.revision, JSON.stringify(next)],
      );
      return true;
    });
  }
  private async list(status: string): Promise<WorkflowCheckpoint[]> {
    const r = await this.db.query<{ snapshot: unknown }>(
      "SELECT snapshot FROM workflow_checkpoints WHERE user_id=$1 AND session_id=$2 AND snapshot->>'status'=$3 ORDER BY updated_at,run_id LIMIT 101",
      [this.owner, this.session, status],
    );
    if (r.rows.length > 100) throw new Error("Too many active workflows");
    return r.rows.map((r) => validateCheckpoint(r.snapshot));
  }
  listWaiting(session: string) {
    return session === this.session ? this.list("waiting_for_input") : Promise.resolve([]);
  }
  listRunning(session: string) {
    return session === this.session ? this.list("running") : Promise.resolve([]);
  }
  async isPaused(runId: string) {
    const r = await this.db.query<{ paused: boolean }>(
      "SELECT paused FROM workflow_checkpoints WHERE run_id=$1 AND user_id=$2 AND session_id=$3",
      [runId, this.owner, this.session],
    );
    return r.rows[0]?.paused ?? false;
  }
  async setPaused(runId: string, revision: number, paused: boolean) {
    const r = await this.db.query(
      `UPDATE workflow_checkpoints SET paused=$5 WHERE run_id=$1 AND user_id=$2 AND session_id=$3 AND revision=$4
      AND (snapshot->>'status'='waiting_for_input' OR snapshot->>'status'='running' AND snapshot->>'executionState'='ready')`,
      [runId, this.owner, this.session, revision, paused],
    );
    return r.rowCount === 1;
  }
}
