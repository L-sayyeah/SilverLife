import path from "node:path";
import { AgentRuntime, DEFAULT_SYSTEM_PROMPT } from "../agent/runtime.ts";
import type { LLMProvider } from "../llm/provider.ts";
import { OpenAICompatibleProvider } from "../llm/openai-compatible.ts";
import { ContextCompactor } from "../agent/compaction.ts";
import { LLMSummarizer } from "../llm/summarizer.ts";
import { PolicyEngine } from "../policy/engine.ts";
import type { ToolApprovalHandler, DeferredApprovalHandler } from "../policy/approval.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { ToolExecutor } from "../tools/executor.ts";
import { searchRecipesTool } from "../tools/recipes.ts";
import { createDemoReminderTool } from "../tools/reminders.ts";
import { SkillRegistry } from "../skills/registry.ts";
import { createLoadSkillTool } from "../skills/tool.ts";
import { WorkflowRegistry } from "../workflow/registry.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import { createStartWorkflowTool } from "../workflow/tool.ts";
import { createWorkflowRegistration } from "../workflow/adapter.ts";
import { createRecipeWorkflow } from "../workflow/recipe.ts";
import { prepareMcpTools } from "../mcp/bootstrap.ts";
import { enableAmapGeocodeCache } from "../mcp/amap.ts";
import { prepareToolDiscovery } from "./tool-discovery.ts";
import { SEARCH_TOOLS_NAME } from "../tools/discovery/search-tool.ts";
import {
  DEFAULT_CONTENT_LIMITS,
  DEFAULT_EXECUTION_LIMITS,
  HOWTOCOOK_CONTENT_LIMITS,
} from "../config/limits.ts";
import { PROJECT_ENV_PATH } from "../config/env.ts";
import { SilverLifeSession, type SessionTraceEvent } from "./session.ts";
import type { AgentTraceEvent } from "../agent/trace.ts";
import { InMemorySessionMemoryStore } from "../memory/session-store.ts";
import { createAgendaTools, AGENDA_POLICY_RULES } from "../tools/domain-tools/agenda.ts";
import type { AgendaService } from "../domains/agenda/service.ts";
import type { AgendaContext } from "../domains/agenda/types.ts";
import {
  createPlanningTools,
  coveredPlanningTool,
  PLANNING_NAMES,
} from "../tools/domain-tools/planning.ts";
import { BusinessResultStore } from "../domains/results.ts";
import type { WorkflowCheckpointStore } from "../memory/checkpoint.ts";
import {
  createMealPlanningWorkflow,
  createTripPlanningWorkflow,
  type PlanningOutput,
} from "../workflow/planning.ts";
import type { WorkflowDefinition } from "../workflow/types.ts";
import { createTaskInputWorkflow } from "../workflow/task-input.ts";
import { createHealthTools, HEALTH_READ_NAMES } from "../tools/domain-tools/health.ts";
import type { HealthRepository } from "../domains/health/repository.ts";
import { createMemoryTools, MEMORY_READ_NAMES } from "../tools/domain-tools/memory.ts";
import { ToolExecutionError } from "../tools/registry.ts";
import { routeHybrid, DEFAULT_ROUTING_TIMEOUT_MS } from "../routing/hybrid.ts";
import type { RoutingContext } from "../routing/types.ts";
import { createRoutingProvider } from "../routing/provider.ts";
import { APP_TASK_RULES } from "../config/prompts.ts";
import { readConversationToolResult } from "../memory/tool-results.ts";
import { guardAgentReplies } from "./response-guard.ts";
import { unavailableServiceNames } from "./startup-errors.ts";

/** Shared provider/catalog, with separate handoff, Workflow, approvals and write guard per session. */
export async function prepareRuntimeFactory(
  options: {
    provider?: LLMProvider;
    offline?: boolean;
    demoReminders?: boolean;
    cacheGeocodes?: boolean;
    mcpSetup?: typeof prepareMcpTools;
    allowPartialMcp?: boolean;
    semanticRouting?: boolean;
    routingProvider?: LLMProvider;
    routingTimeoutMs?: number;
  } = {},
) {
  const provider =
    options.provider ??
    new OpenAICompatibleProvider({
      apiKey: process.env.LLM_API_KEY ?? "",
      model: process.env.LLM_MODEL ?? "",
      baseUrl: process.env.LLM_BASE_URL ?? "https://api.openai.com/v1",
      timeoutMs: 60_000,
    });
  const routingMode = process.env.INTENT_ROUTING_MODE ?? "hybrid";
  if (!["rules", "hybrid"].includes(routingMode)) throw new Error("INVALID_INTENT_ROUTING_MODE");
  const routingEnabled = options.semanticRouting ?? (!options.offline && routingMode === "hybrid");
  const routingProvider =
    options.routingProvider ??
    (routingEnabled && !options.provider ? createRoutingProvider() : provider);
  const routingTimeoutMs =
    options.routingTimeoutMs ??
    Number(process.env.INTENT_ROUTING_TIMEOUT_MS ?? DEFAULT_ROUTING_TIMEOUT_MS);
  if (!Number.isSafeInteger(routingTimeoutMs) || routingTimeoutMs < 100 || routingTimeoutMs > 15000)
    throw new Error("INVALID_ROUTING_TIMEOUT");
  const base = new ToolRegistry();
  if (options.demoReminders !== false) base.register(createDemoReminderTool().tool);
  const noAgenda = async (): Promise<AgendaService> => {
    throw new Error("AGENDA_NOT_CONFIGURED");
  };
  const defaultAgendaContext = (): AgendaContext => ({
    sessionId: "metadata",
    requestId: "read",
    input: "",
    referenceAt: new Date().toISOString(),
    timeZone: "Asia/Shanghai",
  });
  for (const tool of createAgendaTools(noAgenda, defaultAgendaContext)) base.register(tool);
  const noHealth = async (): Promise<HealthRepository> => {
    throw new Error("HEALTH_NOT_CONFIGURED");
  };
  for (const tool of createHealthTools({
    repository: noHealth,
    context: defaultAgendaContext,
    results: new BusinessResultStore("metadata"),
  }))
    base.register(tool);
  const skills = new SkillRegistry(path.join(path.dirname(PROJECT_ENV_PATH), "skills"));
  const noMemory = async (): Promise<never> => {
    throw new ToolExecutionError("MEMORY_NOT_AVAILABLE", "存储暂时不可用。");
  };
  for (const tool of createMemoryTools({ history: noMemory, preferences: noMemory }))
    base.register(tool);
  if ((await skills.discover()).length) base.register(createLoadSkillTool(skills));
  const remote = new ToolRegistry();
  const mcp = options.mcpSetup
    ? await options.mcpSetup(remote, { allowPartial: options.allowPartialMcp })
    : options.offline
      ? undefined
      : await prepareMcpTools(remote, { allowPartial: options.allowPartialMcp });
  try {
    const unavailable = unavailableServiceNames(mcp?.reports ?? []);
    const howtocookUnavailable =
      mcp?.reports.some((r) => r.serverId === "howtocook" && r.status === "failed") ?? false;
    if (mcp) {
      if (options.cacheGeocodes !== false) enableAmapGeocodeCache(remote, mcp.tools);
      for (const spec of remote.listSpecs())
        if (!mcp.tools.some((e) => e.localName === spec.name && coveredPlanningTool(e)))
          base.register(remote.get(spec.name)!);
    }
    const limits = mcp?.tools.some((tool) => tool.serverId === "howtocook")
      ? HOWTOCOOK_CONTENT_LIMITS
      : DEFAULT_CONTENT_LIMITS;
    const policy = new PolicyEngine([
      { toolName: SEARCH_TOOLS_NAME, effect: "read" },
      { toolName: "searchRecipes", effect: "read" },
      { toolName: "loadSkill", effect: "read" },
      { toolName: "startWorkflow", effect: "read" },
      { toolName: "createReminder", effect: "write" },
      ...AGENDA_POLICY_RULES,
      ...HEALTH_READ_NAMES.map((toolName) => ({ toolName, effect: "read" as const })),
      ...MEMORY_READ_NAMES.map((toolName) => ({ toolName, effect: "read" as const })),
      ...PLANNING_NAMES.map((toolName) => ({ toolName, effect: "read" as const })),
      ...(mcp?.policyRules ?? []),
    ]);
    const remoteExecutor = new ToolExecutor(remote, {
      policyEngine: policy,
      timeoutMs: 12_000,
      resultBudget: { maxOutputChars: limits.toolResultChars },
    });
    const planning = (
      results: BusinessResultStore,
      context: () => {
        requestId: string;
        input: string;
        taskId?: string;
        referenceAt?: string;
        timeZone?: string;
      },
      extras: Pick<
        Parameters<typeof createPlanningTools>[0],
        "preferences" | "published" | "called" | "requestInput" | "readConversationResult"
      > = {},
    ) =>
      createPlanningTools({
        catalog: mcp?.tools ?? [],
        executor: remoteExecutor,
        results,
        context,
        ...extras,
      });
    for (const tool of planning(new BusinessResultStore("metadata"), () => ({
      requestId: "read",
      input: "",
    })))
      base.register(tool);
    if (!base.get("findRecipes") && !howtocookUnavailable) base.register(searchRecipesTool);
    function workflowsFor(
      registry: ToolRegistry,
      approvalHandler?: ToolApprovalHandler,
      checkpointStore?: WorkflowCheckpointStore,
      results = new BusinessResultStore("metadata"),
      deferredApproval?: DeferredApprovalHandler,
    ) {
      const workflows = new WorkflowRegistry(checkpointStore);
      workflows.register(
        createWorkflowRegistration(createTaskInputWorkflow(results), {
          checkpointStore: workflows.checkpoints,
          description: "应用内部绑定输入卡；由表单工具或地点查询自动启动。",
          renderOutput: (o) => o.text,
          projectFacts: (o) => ({ resultId: o.resultId }),
          services: {
            executor: new ToolExecutor(registry, {
              policyEngine: policy,
              approvalHandler,
              deferredApproval,
              timeoutMs: 30000,
              resultBudget: { maxOutputChars: limits.toolResultChars },
            }),
          },
          maxStepsPerInvocation: 4,
          maxToolCallsPerInvocation: 1,
          maxModelCallsPerInvocation: 0,
        }),
      );
      if (registry.get("searchRecipes") && !registry.get("findRecipes"))
        workflows.register(
          createWorkflowRegistration(createRecipeWorkflow(), {
            checkpointStore: workflows.checkpoints,
            services: {
              provider,
              executor: new ToolExecutor(registry, {
                policyEngine: policy,
                approvalHandler,
                approvalTimeoutMs: 60_000,
                resultBudget: { maxOutputChars: limits.toolResultChars },
              }),
            },
            description: "根据食材推荐家常菜，支持补充必要信息；使用本地演示菜谱。",
            renderOutput: (output) => output,
            maxStepsPerInvocation: DEFAULT_EXECUTION_LIMITS.workflowSteps,
            maxToolCallsPerInvocation: DEFAULT_EXECUTION_LIMITS.workflowToolCalls,
            maxModelCallsPerInvocation: DEFAULT_EXECUTION_LIMITS.workflowModelCalls,
            maxToolResultCharsPerInvocation: limits.runToolResultChars,
            maxModelInputTokens: DEFAULT_CONTENT_LIMITS.workflowModelInputTokens,
            maxModelOutputChars: DEFAULT_CONTENT_LIMITS.workflowModelOutputChars,
            modelTimeoutMs: 15_000,
          }),
        );
      function registerPlanning<S>(definition: WorkflowDefinition<S, PlanningOutput>) {
        if (!registry.get(definition.id === "meal-planning" ? "planMeals" : "planRoute")) return;
        workflows.register(
          createWorkflowRegistration(definition, {
            checkpointStore: workflows.checkpoints,
            description:
              definition.id === "meal-planning"
                ? "多人或一周菜单：收集人数和忌口，生成真实菜单、做法和购物清单；仅查看一道菜直接findRecipes。"
                : "需要补充地点或消歧的出行规划；信息完整的单段路线直接planRoute，结果支持展开和关联日历。",
            renderOutput: (o) => o.text,
            projectFacts: (o) => ({ resultId: o.resultId }),
            services: {
              provider,
              executor: new ToolExecutor(registry, {
                policyEngine: policy,
                approvalHandler,
                timeoutMs: 30_000,
                resultBudget: { maxOutputChars: limits.toolResultChars },
              }),
            },
            maxModelCallsPerInvocation: 2,
            maxToolCallsPerInvocation: 2,
            maxStepsPerInvocation: 4,
            modelTimeoutMs: 15_000,
            maxToolResultCharsPerInvocation: limits.runToolResultChars,
          }),
        );
      }
      registerPlanning(createMealPlanningWorkflow());
      registerPlanning(createTripPlanningWorkflow());
      return workflows;
    }
    base.register(
      createStartWorkflowTool(workflowsFor(base), new WorkflowHandoff(), {
        isAllowed: (id) => id !== "task-input",
      }),
    );
    const discovery = options.offline
      ? undefined
      : await prepareToolDiscovery({
          registry: base,
          policyEngine: policy,
          approvalHandler: async () => false,
        });
    const contextReadToolNames = (mcp?.tools ?? [])
      .filter((t) => t.effect === "read" && base.get(t.localName))
      .map((t) => t.localName);
    const agentProvider = guardAgentReplies(
      provider,
      new Set(
        (mcp?.tools ?? [])
          .filter(
            (t) =>
              t.serverId === "amap" && t.remoteName === "maps_around_search" && t.effect === "read",
          )
          .map((t) => t.localName),
      ),
    );
    return {
      mcpReports: structuredClone(mcp?.reports ?? []),
      contextReadToolNames,
      tools: base.listSpecs().length,
      route: (context: RoutingContext, signal?: AbortSignal) =>
        routeHybrid(context, {
          enabled: routingEnabled,
          provider: routingProvider,
          timeoutMs: routingTimeoutMs,
          signal,
        }),
      routingTools: Object.fromEntries([
        ...base.listSpecs().map((t) => [t.name, t.name]),
        ...(mcp?.tools ?? [])
          .filter((t) => base.get(t.localName))
          .map((t) => [`${t.serverId}.${t.remoteName}`, t.localName]),
      ]),
      describeTool(name: string) {
        return base.get(name)?.description ?? name;
      },
      createSession(
        id: string,
        handlers: {
          approvalHandler?: ToolApprovalHandler;
          deferredApproval?: DeferredApprovalHandler;
          agendaService?: () => Promise<AgendaService>;
          healthRepository?: () => Promise<HealthRepository>;
          history?: Parameters<typeof createMemoryTools>[0]["history"];
          listPreferences?: Parameters<typeof createMemoryTools>[0]["preferences"];
          agendaContext?: () => AgendaContext;
          checkpointStore?: WorkflowCheckpointStore;
          results?: BusinessResultStore;
          planningContext?: () => {
            requestId: string;
            input: string;
            taskId?: string;
            referenceAt?: string;
            timeZone?: string;
          };
          preferences?: () => Promise<{ text: string; source: string }[]>;
          onBusinessResult?: (id: string) => void;
          onRemoteCall?: (name: string, args: Record<string, unknown>) => void;
          onAgentEvent?: (event: AgentTraceEvent) => void;
          onSessionEvent?: (event: SessionTraceEvent) => void;
        } = {},
      ) {
        const memoryStore = new InMemorySessionMemoryStore({ maxAgentRuns: 2 });
        const registry = new ToolRegistry();
        const handoff = new WorkflowHandoff();
        const results = handlers.results ?? new BusinessResultStore(id);
        for (const spec of base.listSpecs())
          if (
            spec.name !== "startWorkflow" &&
            !PLANNING_NAMES.some((name) => name === spec.name) &&
            !HEALTH_READ_NAMES.some((name) => name === spec.name) &&
            !MEMORY_READ_NAMES.some((name) => name === spec.name) &&
            !(spec.name === "searchRecipes" && base.get("findRecipes")) &&
            !AGENDA_POLICY_RULES.some((r) => r.toolName === spec.name)
          )
            registry.register(base.get(spec.name)!);
        for (const tool of createAgendaTools(
          handlers.agendaService ?? noAgenda,
          handlers.agendaContext ?? defaultAgendaContext,
        ))
          registry.register(tool);
        for (const tool of planning(
          results,
          handlers.planningContext ?? (() => ({ requestId: "local", input: "" })),
          {
            preferences: handlers.preferences,
            published: handlers.onBusinessResult,
            called: handlers.onRemoteCall,
            readConversationResult: (ref) =>
              readConversationToolResult(
                memoryStore.loadAgentContext(id)?.messages ?? [],
                contextReadToolNames,
                ref,
              ),
            requestInput: (resultId) => {
              const status = handoff.request("task-input", resultId);
              if (status === "conflict") throw new Error("INPUT_HANDOFF_CONFLICT");
            },
          },
        ))
          registry.register(tool);
        const workflows = workflowsFor(
          registry,
          handlers.approvalHandler,
          handlers.checkpointStore,
          results,
          handlers.deferredApproval,
        );
        for (const tool of createHealthTools({
          repository: handlers.healthRepository ?? noHealth,
          context: handlers.agendaContext ?? defaultAgendaContext,
          results,
          published: handlers.onBusinessResult,
        }))
          registry.register(tool);
        registry.register(
          createStartWorkflowTool(workflows, handoff, { isAllowed: (id) => id !== "task-input" }),
        );
        for (const tool of createMemoryTools({
          history: handlers.history ?? noMemory,
          preferences: handlers.listPreferences ?? noMemory,
        }))
          registry.register(tool);
        const agent = new AgentRuntime(agentProvider, registry, {
          systemPrompt: `${DEFAULT_SYSTEM_PROMPT}\n${APP_TASK_RULES}${unavailable.length ? `\n当前${unavailable.join("、")}服务不可用，相关工具已暂停。需要这些服务的实时查询应如实说明暂不可用，不虚构查询结果，不将演示数据称为实际查询结果。` : ""}`,
          maxModelCalls: DEFAULT_EXECUTION_LIMITS.agentModelCalls,
          maxToolCalls: DEFAULT_EXECUTION_LIMITS.agentToolCalls,
          toolTimeoutMs: 30_000,
          policyEngine: policy,
          approvalHandler: handlers.approvalHandler,
          deferredApproval: handlers.deferredApproval,
          approvalTimeoutMs: 60_000,
          toolExposure: discovery
            ? {
                ...discovery.toolExposure,
                alwaysVisibleToolNames: [
                  ...(discovery.toolExposure.alwaysVisibleToolNames ?? []),
                  "requestTaskForm",
                ],
              }
            : undefined,
          toolResultBudget: { maxOutputChars: limits.toolResultChars },
          maxRunToolResultChars: limits.runToolResultChars,
          maxEstimatedInputTokens: DEFAULT_CONTENT_LIMITS.contextInputTokens,
          compactor: new ContextCompactor(new LLMSummarizer(provider), {
            maxEstimatedInputTokens: DEFAULT_CONTENT_LIMITS.contextInputTokens,
          }),
          onEvent: handlers.onAgentEvent,
        });
        return new SilverLifeSession(agent, workflows, handoff, {
          id,
          onEvent: handlers.onSessionEvent,
          memoryStore,
        });
      },
      async close() {
        await mcp?.close();
      },
    };
  } catch (error) {
    await mcp?.close();
    throw error;
  }
}
