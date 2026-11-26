import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadProjectEnv } from "../config/env.ts";
import {
  DEFAULT_CONTENT_LIMITS,
  DEFAULT_EXECUTION_LIMITS,
  HOWTOCOOK_CONTENT_LIMITS,
} from "../config/limits.ts";

import { ContextCompactor } from "../agent/compaction.ts";
import { LLMSummarizer } from "../llm/summarizer.ts";
import { AgentRuntime } from "../agent/runtime.ts";
import { OpenAICompatibleProvider } from "../llm/openai-compatible.ts";
import type { ToolApprovalHandler } from "../policy/approval.ts";
import { PolicyEngine } from "../policy/engine.ts";
import { ToolRegistry } from "../tools/registry.ts";
import { searchRecipesTool } from "../tools/recipes.ts";
import { createDemoReminderTool } from "../tools/reminders.ts";
import { SkillRegistry } from "../skills/registry.ts";
import { createLoadSkillTool } from "../skills/tool.ts";
import { ToolExecutor } from "../tools/executor.ts";
import { WorkflowRegistry } from "../workflow/registry.ts";
import { createWorkflowRegistration } from "../workflow/adapter.ts";
import { createRecipeWorkflow } from "../workflow/recipe.ts";
import { WorkflowHandoff } from "../workflow/handoff.ts";
import { createStartWorkflowTool } from "../workflow/tool.ts";
import { prepareMcpTools } from "../mcp/bootstrap.ts";
import { enableAmapGeocodeCache } from "../mcp/amap.ts";
import { SilverLifeSession } from "./session.ts";
import { prepareToolDiscovery } from "./tool-discovery.ts";
import { SEARCH_TOOLS_NAME } from "../tools/discovery/search-tool.ts";
import { createFileTraceLogger, type FileTraceLogger } from "../observability/trace.ts";
import { createSessionTraceBridge } from "../observability/session-trace.ts";
import { readMemoryDatabaseOptions } from "../memory/persistence/config.ts";
import { preparePersistentMemory } from "./persistent-memory.ts";

async function main(): Promise<void> {
  loadProjectEnv();
  let sessionId: string = randomUUID();
  let traceLogger: FileTraceLogger | undefined;
  let trace = createSessionTraceBridge(sessionId, (event) => traceLogger?.write(event));
  // 1. 读取模型配置
  const apiKey = process.env.LLM_API_KEY;
  const model = process.env.LLM_MODEL;

  if (!apiKey || !model) {
    throw new Error("请先设置 LLM_API_KEY 和 LLM_MODEL 环境变量");
  }

  // 2. 创建真实模型 Provider
  const provider = new OpenAICompatibleProvider({
    apiKey,
    model,
    baseUrl: process.env.LLM_BASE_URL ?? "https://api.openai.com/v1",
    timeoutMs: 60_000,
  });

  // 3. 注册 SilverLife 工具
  const registry = new ToolRegistry();

  registry.register(searchRecipesTool);
  registry.register(createDemoReminderTool().tool);

  const skillRegistry = new SkillRegistry(path.resolve(process.cwd(), "skills"));
  const availableSkills = await skillRegistry.discover();
  console.log(`Loaded ${availableSkills.length} Skill descriptors`);

  if (availableSkills.length > 0) {
    registry.register(createLoadSkillTool(skillRegistry));
  }

  // 审批回调会使用同一个终端输入接口。
  const rl = createInterface({ input: stdin, output: stdout });
  let mcp: Awaited<ReturnType<typeof prepareMcpTools>> | undefined;
  let persistentMemory: Awaited<ReturnType<typeof preparePersistentMemory>> | undefined;

  try {
    if (process.env.AGENT_MEMORY === "1") {
      persistentMemory = await preparePersistentMemory(
        readMemoryDatabaseOptions(),
        process.env.WEB_USER_ID?.trim() || "local_user",
      ).catch(() => {
        throw new Error("数据库记忆启动失败，请检查连接配置和迁移权限。");
      });
      const existingId = process.env.AGENT_SESSION_ID?.trim();
      const savedSession = existingId
        ? await persistentMemory.sessions.get(persistentMemory.principal, existingId)
        : await persistentMemory.sessions.create(persistentMemory.principal, "CLI 对话");
      sessionId = savedSession.id;
      trace = createSessionTraceBridge(sessionId, (event) => traceLogger?.write(event));
    }
    if (process.env.AGENT_TRACE === "1") {
      traceLogger = await createFileTraceLogger(
        process.env.AGENT_TRACE_FILE?.trim() || path.resolve("logs", `trace-${sessionId}.jsonl`),
        {
          onError() {
            console.error("Trace 日志写入失败，请检查磁盘空间和写入权限");
            process.exitCode = 1;
          },
        },
      );
      console.log(`Trace 日志文件：${traceLogger.filePath}`);
    }
    // 先完成 MCP 发现和注册，再创建共用的 Policy 和 Runtime。
    mcp = await prepareMcpTools(registry);
    enableAmapGeocodeCache(registry, mcp.tools);
    console.log(`Loaded ${mcp.tools.length} approved MCP tool(s)`);
    const resultLimits = mcp.tools.some((tool) => tool.serverId === "howtocook")
      ? HOWTOCOOK_CONTENT_LIMITS
      : DEFAULT_CONTENT_LIMITS;
    const mcpWriteTools = new Map(
      mcp.tools.filter((tool) => tool.effect === "write").map((tool) => [tool.localName, tool]),
    );
    const policyEngine = new PolicyEngine([
      { toolName: SEARCH_TOOLS_NAME, effect: "read" },
      {
        toolName: "searchRecipes",
        effect: "read",
        enabled: true,
      },
      {
        toolName: "loadSkill",
        effect: "read",
      },
      {
        // 这里只允许登记流程申请；实际写操作仍在业务工具处单独审批。
        toolName: "startWorkflow",
        effect: "read",
      },
      {
        toolName: "createReminder",
        effect: "write",
      },
      ...mcp.policyRules,
    ]);

    const approvalHandler: ToolApprovalHandler = async (request) => {
      const mcpTool = mcpWriteTools.get(request.toolName);
      if (request.signal.aborted || (request.toolName !== "createReminder" && !mcpTool)) {
        return false;
      }

      let value: unknown;
      try {
        value = JSON.parse(request.argumentsJson);
      } catch {
        return false;
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
      }

      const args = value as Record<string, unknown>;
      if (mcpTool) {
        console.log("\nSilverLife 请求执行以下 MCP 写操作：");
        console.log(`服务：${mcpTool.serverId}`);
        console.log(`工具：${mcpTool.remoteName}`);
        console.log(`说明：${mcpTool.description}`);
        console.log(JSON.stringify(args, null, 2));
        const answer = await rl.question("\n确认执行吗？输入“确认”才会执行：", {
          signal: request.signal,
        });
        return answer.trim() === "确认";
      }
      if (
        typeof args.time !== "string" ||
        typeof args.text !== "string" ||
        !args.time.trim() ||
        !args.text.trim() ||
        args.time.length > 100 ||
        args.text.length > 500 ||
        Object.keys(args).some((key) => key !== "time" && key !== "text")
      ) {
        return false;
      }

      console.log("\nSilverLife 请求执行以下演示操作：");
      console.log("工具：createReminder");
      console.log(JSON.stringify({ time: args.time, text: args.text }, null, 2));
      console.log("仅写入当前程序内存，不会设置系统提醒或发出通知。");

      const answer = await rl.question("\n确认创建吗？输入“确认”才会执行：", {
        signal: request.signal,
      });
      return answer.trim() === "确认";
    };

    const workflowExecutor = new ToolExecutor(registry, {
      policyEngine,
      approvalHandler,
      approvalTimeoutMs: 60_000,
      resultBudget: { maxOutputChars: resultLimits.toolResultChars },
    });
    const workflows = new WorkflowRegistry();
    workflows.register(
      createWorkflowRegistration(createRecipeWorkflow(), {
        checkpointStore: workflows.checkpoints,
        services: { provider, executor: workflowExecutor },
        description: "根据食材推荐家常菜，支持补充必要信息；使用本地演示菜谱。",
        renderOutput: (output) => output,
        maxStepsPerInvocation: DEFAULT_EXECUTION_LIMITS.workflowSteps,
        maxToolCallsPerInvocation: DEFAULT_EXECUTION_LIMITS.workflowToolCalls,
        maxToolResultCharsPerInvocation: resultLimits.runToolResultChars,
        maxModelCallsPerInvocation: DEFAULT_EXECUTION_LIMITS.workflowModelCalls,
        maxModelInputTokens: DEFAULT_CONTENT_LIMITS.workflowModelInputTokens,
        maxModelOutputChars: DEFAULT_CONTENT_LIMITS.workflowModelOutputChars,
        modelTimeoutMs: 15_000,
      }),
    );
    const handoff = new WorkflowHandoff();
    registry.register(createStartWorkflowTool(workflows, handoff));

    const toolDiscovery = await prepareToolDiscovery({ registry, policyEngine, approvalHandler });
    if (toolDiscovery) {
      console.log(`Semantic tool search enabled (${toolDiscovery.indexedTools} indexed tools)`);
    }

    // 4. 创建 Agent Runtime
    const maxEstimatedInputTokens = DEFAULT_CONTENT_LIMITS.contextInputTokens;
    const agent = new AgentRuntime(provider, registry, {
      maxModelCalls: DEFAULT_EXECUTION_LIMITS.agentModelCalls,
      maxToolCalls: DEFAULT_EXECUTION_LIMITS.agentToolCalls,
      toolResultBudget: { maxOutputChars: resultLimits.toolResultChars },
      maxRunToolResultChars: resultLimits.runToolResultChars,
      maxEstimatedInputTokens,
      policyEngine,
      approvalHandler,
      approvalTimeoutMs: 60_000,
      toolExposure: toolDiscovery?.toolExposure,
      compactor: new ContextCompactor(new LLMSummarizer(provider), {
        maxEstimatedInputTokens,
      }),

      onEvent: (event) => {
        if (event.type === "tool_started") console.log(`[ToolCall] ${event.toolName}`);
        trace.agent(event);
      },
    });
    const createSession = () =>
      new SilverLifeSession(agent, workflows, handoff, {
        id: sessionId,
        onEvent: (event) => {
          if (event.type === "workflow_tool_started") console.log(`[ToolCall] ${event.toolName}`);
          trace.session(event);
        },
      });
    let session = createSession();

    let activeController: AbortController | null = null;

    rl.on("SIGINT", () => {
      if (activeController) {
        activeController.abort();
        console.log("\n正在取消当前任务...");
      } else {
        console.log("\n输入 /exit 可以退出程序。");
      }
    });

    console.log("SilverLife 已启动。");
    if (persistentMemory) {
      console.log(`数据库会话：${sessionId}（设置 AGENT_SESSION_ID 可恢复）`);
      console.log("已启用对话保存；输入 /recall 加问题可显式参考以前的对话。");
    }
    console.log("提醒功能仅为内存演示，不会设置系统提醒或发出通知。");
    console.log("输入 /exit 退出，/reset 清空当前会话，/cancel 取消当前任务。\n");

    while (true) {
      let userInput: string;

      try {
        userInput = (await rl.question("你> ")).trim();
      } catch {
        // Ctrl+C 或输入流关闭
        break;
      }

      if (!userInput) {
        continue;
      }

      if (userInput === "/exit") {
        break;
      }

      if (userInput === "/reset") {
        await session.reset();
        if (persistentMemory) {
          const fresh = await persistentMemory.sessions.create(
            persistentMemory.principal,
            "CLI 对话",
          );
          sessionId = fresh.id;
          trace = createSessionTraceBridge(sessionId, (event) => traceLogger?.write(event));
          session = createSession();
          console.log(`数据库新会话：${sessionId}`);
        }
        console.log("当前会话已重置。\n");
        continue;
      }

      try {
        // Session 决定请求 Agent，或恢复等待中的 Workflow。
        activeController = new AbortController();

        if (persistentMemory) {
          const recallHistory = userInput.startsWith("/recall ");
          const input = recallHistory ? userInput.slice(8).trim() : userInput;
          const result = await persistentMemory
            .conversation(session)
            .answer(persistentMemory.principal, sessionId, randomUUID(), input, {
              signal: activeController.signal,
              recallHistory,
            });
          console.log(`SilverLife> ${result.turn.output ?? "本轮未完成，请核查会话记录。"}\n`);
        } else {
          const result = await session.handle(userInput, { signal: activeController.signal });
          console.log(`SilverLife> ${result.text}\n`);
        }
      } catch (error) {
        const message = persistentMemory
          ? "本轮请求未完成，请先核查会话记录和操作结果。"
          : error instanceof Error
            ? error.message
            : "未知错误";

        console.error(`请求失败：${message}\n`);
      } finally {
        activeController = null;
      }
    }
  } finally {
    try {
      rl.close();
    } finally {
      try {
        await mcp?.close();
      } finally {
        try {
          await persistentMemory?.close();
        } finally {
          await traceLogger?.close();
        }
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "启动失败");

  process.exitCode = 1;
});
