import { afterEach, beforeEach, describe, expect, it } from "vitest";

import Type from "typebox";

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";

import os from "node:os";
import path from "node:path";

import type { AgentMessage, ModelResponse } from "../src/agent/types.ts";

import type { LLMProvider } from "../src/llm/provider.ts";

import { AgentRuntime } from "../src/agent/runtime.ts";

import { PolicyEngine } from "../src/policy/engine.ts";

import { ToolRegistry, defineTool } from "../src/tools/registry.ts";

import { ToolExecutor } from "../src/tools/executor.ts";

import { SkillRegistry } from "../src/skills/registry.ts";

import { createLoadSkillTool } from "../src/skills/tool.ts";

let tempRoot: string;
let skillRegistry: SkillRegistry;
let toolRegistry: ToolRegistry;

const skillName = "recipe-recommendation";

const skillCall = {
  id: "call_skill_001",
  name: "loadSkill",
  argumentsJson: JSON.stringify({
    name: skillName,
  }),
};

function policy(allowSkill = true): PolicyEngine {
  return new PolicyEngine([
    {
      toolName: "searchRecipes",
      effect: "read",
    },
    ...(allowSkill
      ? [
          {
            toolName: "loadSkill",
            effect: "read" as const,
          },
        ]
      : []),
  ]);
}

function toolMessages(messages: AgentMessage[]) {
  return messages.filter(
    (message): message is Extract<AgentMessage, { role: "tool" }> => message.role === "tool",
  );
}

async function installSkill(body: string): Promise<void> {
  const directory = path.join(tempRoot, skillName);

  await mkdir(directory, {
    recursive: true,
  });

  const markdown = [
    "---",
    `name: ${skillName}`,
    "description: 根据食材推荐家常菜",
    "---",
    "",
    "# Recipe Recommendation",
    "",
    body,
  ].join("\n");

  await writeFile(path.join(directory, "SKILL.md"), markdown, "utf8");
}

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), "silverlife-llm-skill-"));

  await installSkill("先查询 searchRecipes，再根据真实结果回答。");

  skillRegistry = new SkillRegistry(tempRoot);

  await skillRegistry.discover();

  toolRegistry = new ToolRegistry();

  toolRegistry.register(createLoadSkillTool(skillRegistry));

  toolRegistry.register(
    defineTool({
      name: "searchRecipes",
      description: "根据食材查询菜谱",
      parameters: Type.Object(
        {
          ingredients: Type.Array(Type.String()),
        },
        {
          additionalProperties: false,
        },
      ),
      execute: async ({ ingredients }) => ({
        recipes: [
          {
            name: "番茄炒蛋",
            ingredients,
          },
        ],
      }),
    }),
  );
});

afterEach(async () => {
  await rm(tempRoot, {
    recursive: true,
    force: true,
  });
});

describe("H3.2 LLM-driven Skill Loading", () => {
  it("LLM loads a Skill and then calls a business tool", async () => {
    let modelCalls = 0;

    const provider: LLMProvider = {
      async generate(messages, tools): Promise<ModelResponse> {
        modelCalls++;

        if (modelCalls === 1) {
          const loadSkillSpec = tools.find((tool) => tool.name === "loadSkill");

          // 模型能看到可用技能目录
          expect(loadSkillSpec).toBeDefined();

          expect(loadSkillSpec!.description).toContain(skillName);

          // 但没有提前看到完整正文
          expect(loadSkillSpec!.description).not.toContain("先查询 searchRecipes");

          // 模拟 LLM 自主选择 Skill
          return {
            type: "tool_calls",
            calls: [skillCall],
          };
        }

        if (modelCalls === 2) {
          const results = toolMessages(messages);

          const loaded = results.find((message) => message.name === "loadSkill");

          expect(loaded).toBeDefined();

          const payload = JSON.parse(loaded!.content);

          expect(payload.ok).toBe(true);

          expect(payload.data.status).toBe("loaded");

          expect(payload.data.skill.instructions).toContain("searchRecipes");

          // 模型在获得 Skill 后，选择业务工具
          return {
            type: "tool_calls",
            calls: [
              {
                id: "call_recipe_001",
                name: "searchRecipes",
                argumentsJson: JSON.stringify({
                  ingredients: ["番茄", "鸡蛋"],
                }),
              },
            ],
          };
        }

        if (modelCalls === 3) {
          const results = toolMessages(messages);

          const recipe = results.find((message) => message.name === "searchRecipes");

          expect(recipe).toBeDefined();

          const payload = JSON.parse(recipe!.content);

          expect(payload.ok).toBe(true);

          expect(payload.data.recipes[0].name).toBe("番茄炒蛋");

          return {
            type: "final",
            content: "可以做番茄炒蛋，食材简单，做法也比较容易。",
          };
        }

        throw new Error("Unexpected model call");
      },
    };

    const agent = new AgentRuntime(provider, toolRegistry, {
      systemPrompt: "你是 SilverLife 生活助手。",
      policyEngine: policy(),
      maxModelCalls: 4,
      maxToolCalls: 3,
      maxEstimatedInputTokens: 12_000,
    });

    const result = await agent.run("家里有番茄和鸡蛋，晚上做点简单的");

    expect(result.status).toBe("completed");

    expect(result.modelCalls).toBe(3);

    expect(result.toolCalls).toBe(2);

    expect(result.text).toContain("番茄炒蛋");
  });

  it("LLM can answer without loading any Skill", async () => {
    let calls = 0;

    const provider: LLMProvider = {
      async generate(_messages, tools): Promise<ModelResponse> {
        calls++;

        expect(tools.some((tool) => tool.name === "loadSkill")).toBe(true);

        // 模拟模型判断普通问候不需要技能
        return {
          type: "final",
          content: "你好！今天想聊些什么？",
        };
      },
    };

    const agent = new AgentRuntime(provider, toolRegistry, {
      policyEngine: policy(),
    });

    const result = await agent.run("你好");

    expect(result.status).toBe("completed");

    expect(result.toolCalls).toBe(0);
    expect(calls).toBe(1);

    expect(toolMessages(result.messages)).toHaveLength(0);
  });

  it("unknown Skill names cannot load arbitrary files", async () => {
    const executor = new ToolExecutor(toolRegistry, {
      policyEngine: policy(),
    });

    const result = await executor.execute({
      id: "call_unknown",
      name: "loadSkill",
      argumentsJson: JSON.stringify({
        name: "unknown-skill",
      }),
    });

    const payload = JSON.parse(result.content);

    expect(payload.data).toMatchObject({
      status: "unavailable",
      code: "SKILL_NOT_FOUND",
    });
  });

  it("rejects path traversal in Skill names", async () => {
    const executor = new ToolExecutor(toolRegistry, {
      policyEngine: policy(),
    });

    const result = await executor.execute({
      id: "call_path",
      name: "loadSkill",
      argumentsJson: JSON.stringify({
        name: "../../secrets",
      }),
    });

    const payload = JSON.parse(result.content);

    // 可能由 TypeBox 参数校验直接拒绝。
    // 无论具体错误码如何，都不能成功加载。
    expect(payload.data?.status).not.toBe("loaded");

    expect(payload.ok).toBe(false);
  });

  it("returns a clear status instead of partial Skill instructions", async () => {
    // 创建一个很长，但未超过 H3.1 文件大小上限的 Skill
    await installSkill("LONG_SKILL_INSTRUCTIONS_".repeat(300));

    await skillRegistry.discover();

    const registry = new ToolRegistry();

    registry.register(
      createLoadSkillTool(skillRegistry, {
        maxSerializedResultChars: 1000,
      }),
    );

    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine([
        {
          toolName: "loadSkill",
          effect: "read",
        },
      ]),
    });

    const result = await executor.execute(skillCall);

    const payload = JSON.parse(result.content);

    expect(payload.data).toMatchObject({
      status: "unavailable",
      code: "SKILL_TOO_LARGE",
    });

    expect(result.content).not.toContain("LONG_SKILL_INSTRUCTIONS_");
  });

  it("Policy rejects loadSkill if it is not authorized", async () => {
    let exposedTools: string[] = [];
    let modelCalls = 0;

    const provider: LLMProvider = {
      async generate(_messages, tools): Promise<ModelResponse> {
        modelCalls++;
        exposedTools = tools.map((tool) => tool.name);

        if (modelCalls > 1) {
          return {
            type: "final",
            content: "该 Skill 未获得加载权限。",
          };
        }

        return {
          type: "tool_calls",
          calls: [skillCall],
        };
      },
    };

    const agent = new AgentRuntime(provider, toolRegistry, {
      policyEngine: policy(false),
      maxModelCalls: 2,
      maxToolCalls: 1,
    });

    // 模型无论是否收到 Tool Spec，
    // 都不能绕过 ToolExecutor 的最终权限检查。
    const result = await agent.run("读取 recipe-recommendation");

    expect(exposedTools).not.toContain("loadSkill");

    expect(
      toolMessages(result.messages).some((message) => {
        const payload = JSON.parse(message.content);

        return payload.error?.code === "POLICY_UNDECLARED_TOOL";
      }),
    ).toBe(true);
  });
});
