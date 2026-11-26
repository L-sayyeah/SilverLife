import type { AgentContextCache, SessionMemoryStore } from "../memory/session-store.ts";
import { ToolWriteGuard } from "../tools/write-guard.ts";
import type { SessionReply } from "./session.ts";

/** 同进程、同 Store、同 sessionId 共享执行权和未确认提交；不代替分布式租约。 */
export interface SessionScope {
  controller: AbortController | null;
  pendingCache?: AgentContextCache;
  pendingReply?: SessionReply;
  pendingCheckpoint?: { workflowId: string; runId: string };
  readonly writeGuard: ToolWriteGuard;
}

const scopes = new WeakMap<SessionMemoryStore, Map<string, SessionScope>>();

export function getSessionScope(store: SessionMemoryStore, sessionId: string): SessionScope {
  let sessions = scopes.get(store);
  if (!sessions) {
    sessions = new Map();
    scopes.set(store, sessions);
  }
  let scope = sessions.get(sessionId);
  if (!scope) {
    scope = { controller: null, writeGuard: new ToolWriteGuard() };
    sessions.set(sessionId, scope);
  }
  return scope;
}
