import type { AgentTraceEvent } from "../agent/trace.ts";
import type { SessionTraceEvent } from "../app/session.ts";

/** 每个 Session 独立创建。关联字段由应用拥有，事件额外字段不能冒充其他任务。 */
export function createSessionTraceBridge(
  sessionId: string,
  write: (event: object) => void,
  onRejected: () => void = () => {},
) {
  let agent: { taskId: string; runId: string } | undefined;
  return {
    agent(event: AgentTraceEvent) {
      if (!agent) {
        onRejected();
        return;
      }
      write({ ...event, sessionId, ...agent });
    },
    session(event: SessionTraceEvent) {
      if (event.sessionId !== undefined && event.sessionId !== sessionId) {
        onRejected();
        return;
      }
      if (event.type === "session_agent_started")
        agent = { taskId: event.taskId, runId: event.runId };
      write({ ...event, sessionId });
      if (event.type === "session_agent_finished") agent = undefined;
    },
  };
}
