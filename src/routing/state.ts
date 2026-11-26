import type { RoutingTask } from "./types.ts";
/** Extract only routing fields, never prompts, tool text, or an executable snapshot. */
export function routingTask(snapshot: {
  runId: string;
  revision: number;
  workflowId: string;
  status: string;
  executionState?: string;
  state: unknown;
}): RoutingTask {
  const state =
    snapshot.state && typeof snapshot.state === "object"
      ? (snapshot.state as Record<string, unknown>)
      : {};
  const raw = state.request ?? state.constraints;
  const request: Record<string, unknown> = {};
  if (raw && typeof raw === "object")
    for (const key of [
      "origin",
      "destination",
      "city",
      "mode",
      "dateExpression",
      "time",
      "peopleCount",
      "allergies",
      "avoidItems",
    ]) {
      const value = (raw as Record<string, unknown>)[key];
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        (Array.isArray(value) && value.every((x) => typeof x === "string"))
      )
        request[key] = value;
    }
  const expectedFields =
    snapshot.workflowId === "meal-planning"
      ? !request.peopleCount
        ? ["peopleCount"]
        : []
      : [
          ...(!request.origin ? ["origin"] : []),
          ...(!request.destination ? ["destination"] : []),
          ...(!request.mode ? ["mode"] : []),
        ];
  const candidates: string[] = [];
  for (const key of ["origins", "destinations"]) {
    const list = state[key];
    if (Array.isArray(list))
      for (const item of list)
        if (item && typeof item === "object" && typeof item.name === "string")
          candidates.push(item.name);
  }
  return {
    ref: snapshot.runId,
    revision: snapshot.revision,
    workflowId: snapshot.workflowId,
    status: snapshot.status,
    paused: false,
    needsVerification: snapshot.status === "running" && snapshot.executionState !== "ready",
    request,
    expectedFields,
    candidates,
    ...(typeof state.choiceResultId === "string"
      ? { choiceResult: state.choiceResultId }
      : state.inputKind === "place_choices" && typeof state.resultId === "string"
        ? { choiceResult: state.resultId }
        : {}),
    ...(state.inputKind === "task_form" && typeof state.resultId === "string"
      ? { formResult: state.resultId }
      : {}),
  };
}
