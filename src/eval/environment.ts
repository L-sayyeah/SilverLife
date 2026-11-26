import { AgentRuntime } from "../agent/runtime.ts";
import type { AgentMessage, ToolCall } from "../agent/types.ts";
import type { AgentTraceEvent } from "../agent/trace.ts";
import { SilverLifeSession } from "../app/session.ts";
import { WorkflowRegistry } from "../workflow/registry.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import { OpenAICompatibleProvider } from "../llm/openai-compatible.ts";
import { PolicyEngine } from "../policy/engine.ts";
import { ToolRegistry, defineTool } from "../tools/registry.ts";
import { HttpEmbeddingProvider } from "../tools/discovery/embedding-provider.ts";
import {
  SemanticToolRetriever,
  type ToolKnowledge,
  type EmbeddingProvider,
} from "../tools/discovery/semantic-retriever.ts";
import { LLMToolReranker } from "../tools/discovery/llm-reranker.ts";
import { createSearchToolsTool } from "../tools/discovery/search-tool.ts";
import { attachMcpToHarness } from "../mcp/harness.ts";
import { createAmapMcpConfig, enableAmapGeocodeCache } from "../mcp/amap.ts";
import type { ToolPolicyRule } from "../policy/types.ts";
import Type from "typebox";
import { UsageRecorder } from "./usage.ts";
import {
  CAPABILITIES,
  registerFixtureTools,
  fixtureVector,
  fixturePlanner,
  fixtureReranker,
  canonicalName,
  businessData,
  businessValid,
  coordinates,
} from "./fixtures.ts";
import type {
  DiscoveryObservation,
  EvalCase,
  EvalExecution,
  EvalMode,
  EvalStrategy,
  EvalTurn,
} from "./types.ts";

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Evaluation requires ${name}`);
  return value;
}

export function validateLiveConfig(): void {
  for (const name of [
    "LLM_API_KEY",
    "LLM_MODEL",
    "EMBEDDING_ENDPOINT",
    "EMBEDDING_API_KEY",
    "EMBEDDING_MODEL",
    "AMAP_MAPS_API_KEY",
  ])
    requiredEnv(name);
}

/** 每个策略连接/建索引一次，案例串行执行；每个案例创建独立 Session。 */
export async function createEvalEnvironment(mode: EvalMode, strategy: EvalStrategy) {
  const setupStarted = performance.now();
  if (mode === "live") validateLiveConfig();
  const registry = new ToolRegistry();
  let currentCase: EvalCase;
  let usage = new UsageRecorder();
  const setup = usage;
  let mcp: Awaited<ReturnType<typeof attachMcpToHarness>> | undefined;
  try {
    let rules: ToolPolicyRule[];
    if (mode === "offline") {
      registerFixtureTools(registry, () => currentCase);
      rules = Object.keys(CAPABILITIES).map((toolName) => ({
        toolName,
        effect: toolName === "createReminder" ? "write" : "read",
      }));
    } else {
      // 真实模式只批准既有高德只读目录；提醒为本地演示，统一拒绝审批。
      mcp = await attachMcpToHarness({ registry, servers: [createAmapMcpConfig()] });
      enableAmapGeocodeCache(registry, mcp.tools);
      registry.register(
        defineTool({
          name: "createReminder",
          description: "创建演示提醒，需要批准",
          parameters: Type.Object({ time: Type.String(), text: Type.String() }),
          execute: () => ({ created: true }),
        }),
      );
      rules = [...mcp.policyRules, { toolName: "createReminder", effect: "write" }];
    }
    const policy = new PolicyEngine([...rules, { toolName: "searchTools", effect: "read" }]);
    const specs = registry.listSpecs();
    const logicalName = (name: string) => (registry.get(name) ? canonicalName(name) : name);
    const embeddings: EmbeddingProvider = {
      embed: async (texts, options) => {
        if (!texts.length) return [];
        const scope = usage;
        scope.counts.embedding++;
        if (mode === "offline") return texts.map(fixtureVector);
        return new HttpEmbeddingProvider({
          endpoint: requiredEnv("EMBEDDING_ENDPOINT"),
          apiKey: requiredEnv("EMBEDDING_API_KEY"),
          model: requiredEnv("EMBEDDING_MODEL"),
          fetchImpl: scope.fetch("embedding"),
        }).embed(texts, options);
      },
    };
    const retriever = strategy === "all-tools" ? undefined : new SemanticToolRetriever(embeddings);
    if (retriever) {
      const cards: ToolKnowledge[] = specs.map((spec) => ({
        name: spec.name,
        description: spec.description,
        capabilities: [spec.description],
        useCases: [],
        limitations: [],
        inputSummary: JSON.stringify(spec.parameters).slice(0, 1024),
        effect: canonicalName(spec.name) === "createReminder" ? "write" : "read",
      }));
      await retriever.build(cards);
    }
    if (strategy === "reranked-agentic") registry.register(createSearchToolsTool());
    setup.totalLatencyMs = performance.now() - setupStarted;
    const setupUsage = setup.snapshot();
    return {
      setupUsage,
      async execute(test: EvalCase, timeoutMs = 120_000): Promise<EvalExecution> {
        currentCase = test;
        usage = new UsageRecorder();
        const scope = usage;
        const started = performance.now();
        const signal = AbortSignal.timeout(timeoutMs);
        const discoveries: DiscoveryObservation[] = [];
        const turns: EvalTurn[] = [];
        const active = new Set<string>();
        const cached = new Set<string>();
        const requested: string[] = [];
        const requestedCalls: ToolCall[] = [];
        const finished = new Map<string, Extract<AgentTraceEvent, { type: "tool_finished" }>>();
        let modelMessages: AgentMessage[];
        let messages: AgentMessage[] = [];
        let failure: string | undefined;
        const model = (role: "agent" | "reranker") =>
          scope.provider(
            mode === "offline"
              ? role === "agent"
                ? fixturePlanner(test)
                : fixtureReranker()
              : new OpenAICompatibleProvider({
                  apiKey: requiredEnv("LLM_API_KEY"),
                  model: requiredEnv("LLM_MODEL"),
                  baseUrl: process.env.LLM_BASE_URL ?? "https://api.openai.com/v1",
                  fetchImpl: scope.fetch(role),
                }),
            role,
          );
        const base = model("agent");
        const reranker =
          strategy === "reranked-agentic" ? new LLMToolReranker(model("reranker")) : undefined;
        const agent = new AgentRuntime(
          {
            generate: async (input, tools, options) => {
              for (const tool of tools) active.add(logicalName(tool.name));
              modelMessages = input;
              const response = await base.generate(input, tools, options);
              if (response.type === "tool_calls") {
                requested.push(...response.calls.map((call) => logicalName(call.name)));
                requestedCalls.push(...response.calls.map((call) => ({ ...call })));
              }
              return response;
            },
          },
          registry,
          {
            policyEngine: policy,
            approvalHandler: async () => false,
            ...(retriever
              ? {
                  toolExposure: {
                    discovery: {
                      discover: async (
                        query: string,
                        options: {
                          limit: number;
                          eligibleToolNames: readonly string[];
                          signal?: AbortSignal;
                        },
                      ) => {
                        const began = performance.now();
                        try {
                          const candidates = await retriever.search(query, {
                            topK: 10,
                            allowedToolNames: new Set(options.eligibleToolNames),
                            signal: options.signal,
                          });
                          const observation = {
                            candidates: candidates.map((item) => canonicalName(item.name)),
                            selected: [] as string[],
                            reranked: Boolean(reranker),
                          };
                          discoveries.push(observation);
                          const selected = reranker
                            ? await reranker.rerank(query, candidates, {
                                limit: Math.min(options.limit, 4),
                                signal: options.signal,
                              })
                            : candidates.slice(0, options.limit);
                          observation.selected = selected.map((item) => canonicalName(item.name));
                          return selected.map((item) => item.name);
                        } finally {
                          scope.discoveryLatencyMs += performance.now() - began;
                        }
                      },
                    },
                    maxActiveTools: strategy === "embedding" ? 3 : 12,
                    ...(strategy === "embedding" ? {} : { agenticSearch: { maxInitialTools: 0 } }),
                  },
                }
              : {}),
            onEvent(event) {
              if (event.type === "tool_finished" && event.cached) cached.add(event.toolCallId);
              if (event.type === "tool_finished") finished.set(event.toolCallId, event);
              if (event.type === "run_failed") failure = `${event.stage.toUpperCase()}_ERROR`;
            },
          },
        );
        const session = new SilverLifeSession(agent, new WorkflowRegistry(), new WorkflowHandoff());
        try {
          for (const input of test.turns) {
            active.clear();
            cached.clear();
            requested.length = 0;
            requestedCalls.length = 0;
            finished.clear();
            modelMessages = [];
            const reply = await session.handle(input, { signal });
            const run = session.getAgentRuns().at(-1);
            const currentMessages =
              run && run.status === reply.status ? run.messages : modelMessages;
            const lastUser = currentMessages.map((item) => item.role).lastIndexOf("user");
            const current = currentMessages.slice(lastUser + 1);
            const observed = [...finished.values()].map((event) => {
              const call = requestedCalls.find((item) => item.id === event.toolCallId);
              const message = current.find(
                (item) => item.role === "tool" && item.toolCallId === event.toolCallId,
              );
              const payload = message?.content ? JSON.parse(message.content) : {};
              const name = logicalName(event.toolName);
              let args: unknown;
              try {
                args = call ? JSON.parse(call.argumentsJson) : null;
              } catch {
                args = call?.argumentsJson ?? null;
              }
              const data = businessData(payload.data);
              return {
                name,
                args,
                ok: event.ok,
                businessValid: payload.ok === true && businessValid(name, args, data),
                locations: payload.ok ? coordinates(data) : [],
                ...(event.errorCode ? { errorCode: event.errorCode } : {}),
                cached: cached.has(event.toolCallId),
              };
            });
            turns.push({
              status: reply.status,
              finalText: reply.text,
              toolCalls: finished.size,
              calls: observed,
              activatedTools: [...active],
              requestedTools: [...requested],
            });
            if (currentMessages.length) messages = currentMessages;
            if (reply.status !== "completed") break;
          }
        } catch {
          failure ??= signal.aborted ? "CASE_TIMEOUT" : "EVALUATION_EXECUTION_ERROR";
        }
        if (signal.aborted) failure ??= "CASE_TIMEOUT";
        scope.totalLatencyMs = performance.now() - started;
        return {
          turns,
          messages,
          discoveries,
          usage: scope.snapshot(),
          ...(failure ? { failure } : {}),
        };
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
