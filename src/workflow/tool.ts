import Type from "typebox";
import { DEFAULT_CONTENT_LIMITS } from "../config/limits.ts";

import { defineTool } from "../tools/registry.ts";
import { WorkflowRegistry } from "./registry.ts";
import { WorkflowHandoff } from "./handoff.ts";

export interface StartWorkflowToolOptions {
  isAllowed?: (workflowId: string) => boolean;
  maxCatalogChars?: number;
}

export function createStartWorkflowTool(
  registry: WorkflowRegistry,
  handoff: WorkflowHandoff,
  options: StartWorkflowToolOptions = {},
) {
  const isAllowed = options.isAllowed ?? (() => true);
  const maxChars = options.maxCatalogChars ?? DEFAULT_CONTENT_LIMITS.catalogChars;
  if (!Number.isSafeInteger(maxChars) || maxChars < 256) {
    throw new Error("maxCatalogChars must be an integer >= 256");
  }
  const registered = registry.list();
  const knownIds = new Set(registered.map((entry) => entry.id));
  const catalog = registered
    .filter((entry) => isAllowed(entry.id))
    .map((entry) => `- ${entry.id}: ${entry.description.replace(/\s+/gu, " ").trim()}`)
    .join("\n");
  if (catalog.length > maxChars) throw new Error("Workflow Catalog exceeds its character budget");

  return defineTool({
    name: "startWorkflow",
    description: [
      "申请启动已登记的确定步骤工作流。可用流程：",
      catalog || "当前没有可用流程。",
      "只登记申请；本次对话成功结束后由应用启动，可能继续询问用户。",
      "每次只申请一个流程。流程使用原始用户请求；此工具不授予业务工具执行权限。",
    ].join("\n"),
    parameters: Type.Object(
      {
        workflowId: Type.String({
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
        }),
      },
      { additionalProperties: false },
    ),
    execute: ({ workflowId }, { signal }) => {
      if (signal?.aborted) throw new Error("Workflow request cancelled");
      if (!knownIds.has(workflowId) || !registry.get(workflowId)) {
        return { status: "unavailable" as const, code: "WORKFLOW_NOT_FOUND" as const, workflowId };
      }
      if (!isAllowed(workflowId)) {
        return { status: "unavailable" as const, code: "WORKFLOW_FORBIDDEN" as const, workflowId };
      }
      return { status: handoff.request(workflowId), workflowId };
    },
  });
}
