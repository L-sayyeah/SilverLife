import { describe, expect, it, vi } from "vitest";

import type { AgentMessage } from "../src/agent/types.ts";

import {
  OpenAICompatibleProvider,
  parseChatCompletion,
  toChatMessages,
} from "../src/llm/openai-compatible.ts";

function makeProvider(fetchImpl: typeof fetch) {
  return new OpenAICompatibleProvider({
    apiKey: "test-only",
    model: "test-function-calling-model",
    baseUrl: "https://example.test/v1",
    fetchImpl,
  });
}

describe("OpenAI-compatible Provider", () => {
  it("applies a classifier output budget and rejects invalid budgets before HTTP", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }),
    );
    const provider = makeProvider(fetchImpl);
    await provider.generate([{ role: "user", content: "synthetic" }], [], {
      maxOutputTokens: 1000,
    });
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({
      max_tokens: 1000,
    });
    await expect(
      provider.generate([{ role: "user", content: "synthetic" }], [], { maxOutputTokens: 0 }),
    ).rejects.toThrow("Invalid model output budget");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("converts internal messages to API messages", () => {
    const messages: AgentMessage[] = [
      {
        role: "user",
        content: "找番茄菜谱",
      },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          {
            id: "call_1",
            name: "searchRecipes",
            argumentsJson: '{"ingredients":["番茄"]}',
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_1",
        name: "searchRecipes",
        content: '{"ok":true}',
      },
    ];

    const result = toChatMessages(messages);

    expect(result[1]).toMatchObject({
      role: "assistant",
      tool_calls: [
        {
          id: "call_1",
          function: {
            name: "searchRecipes",
          },
        },
      ],
    });

    expect(result[2]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: '{"ok":true}',
    });
  });

  it("sends tool specs and parses function calls", async () => {
    const mockedFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",

                message: {
                  role: "assistant",
                  content: null,

                  tool_calls: [
                    {
                      id: "call_42",
                      type: "function",

                      function: {
                        name: "searchRecipes",
                        arguments: '{"ingredients":["鸡蛋"]}',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        ),
    );

    const provider = makeProvider(mockedFetch);

    const response = await provider.generate(
      [
        {
          role: "user",
          content: "有什么菜？",
        },
      ],
      [
        {
          name: "searchRecipes",
          description: "搜索菜谱",
          parameters: {
            type: "object",
            properties: {},
          },
        },
      ],
    );

    expect(response).toMatchObject({
      type: "tool_calls",
      calls: [
        {
          id: "call_42",
          name: "searchRecipes",
        },
      ],
    });

    // 检查发出的 HTTP 请求
    const [url, options] = mockedFetch.mock.calls[0];

    expect(url).toBe("https://example.test/v1/chat/completions");

    const sent = JSON.parse(String(options?.body));

    expect(sent.tools[0].function.name).toBe("searchRecipes");

    expect(sent.tool_choice).toBe("auto");
  });

  it("parses direct model replies", () => {
    const response = parseChatCompletion({
      choices: [
        {
          message: {
            content: "您好！",
          },
        },
      ],
    });

    expect(response).toEqual({
      type: "final",
      content: "您好！",
    });
  });

  it("rejects truncated responses", () => {
    expect(() =>
      parseChatCompletion({
        choices: [
          {
            finish_reason: "length",
            message: {
              content: null,
            },
          },
        ],
      }),
    ).toThrow("truncated");
  });

  it("reports HTTP failures", async () => {
    const provider = makeProvider(
      async () =>
        new Response("sensitive-data", {
          status: 429,
        }),
    );

    await expect(
      provider.generate(
        [
          {
            role: "user",
            content: "你好",
          },
        ],
        [],
      ),
    ).rejects.toThrow("HTTP 429");
  });
});
