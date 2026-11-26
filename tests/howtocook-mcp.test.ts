import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHowToCookMcpConfig } from "../src/mcp/howtocook.ts";
import type { McpConnector, McpPeer } from "../src/mcp/types.ts";
import { DEFAULT_CONTENT_LIMITS, HOWTOCOOK_CONTENT_LIMITS } from "../src/config/limits.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import {
  howtocookRemoteTools,
  howtocookRecipe,
  howtocookDinner,
  howtocookWeek,
  howtocookLargeWeek,
  howtocookBigWeek,
} from "./helpers/howtocook-fixture.ts";

const mocks = vi.hoisted(() => ({
  connect: vi.fn<McpConnector>(),
  listTools: vi.fn<McpPeer["listTools"]>(),
  callTool: vi.fn<McpPeer["callTool"]>(),
  close: vi.fn<McpPeer["close"]>(),
}));
vi.mock("../src/mcp/client.ts", () => ({ connectMcp: mocks.connect }));

let originalExitCode: typeof process.exitCode;
beforeEach(() => {
  vi.resetModules();
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv("HOWTOCOOK_MCP_URL", "https://private.example.test/mcp");
  vi.stubEnv("HOWTOCOOK_MCP_TOKEN", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.listTools.mockResolvedValue(howtocookRemoteTools);
  mocks.callTool.mockImplementation(async (tool) => ({
    isError: false,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          tool === "mcp_howtocook_getRecipeById"
            ? howtocookRecipe
            : tool === "mcp_howtocook_whatToEat"
              ? howtocookDinner
              : howtocookWeek,
        ),
      },
    ],
  }));
  mocks.close.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({
    listTools: mocks.listTools,
    callTool: mocks.callTool,
    close: mocks.close,
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const mock of Object.values(mocks)) mock.mockReset();
  process.exitCode = originalExitCode;
});

async function executeText(
  text: string,
  compactJsonText = true,
  maxOutputChars: number = HOWTOCOOK_CONTENT_LIMITS.toolResultChars,
  maxTextChars: number = HOWTOCOOK_CONTENT_LIMITS.mcpTextChars,
) {
  mocks.callTool.mockResolvedValue({ isError: false, content: [{ type: "text", text }] });
  const registry = new ToolRegistry();
  const mcp = await attachMcpToHarness({
    registry,
    servers: [{ ...createHowToCookMcpConfig(), compactJsonText, maxTextChars }],
  });
  try {
    const entry = mcp.tools.find((tool) => tool.remoteName === "mcp_howtocook_getRecipeById")!;
    const executor = new ToolExecutor(registry, {
      policyEngine: new PolicyEngine(mcp.policyRules),
      resultBudget: { maxOutputChars },
    });
    const message = await executor.execute({
      id: "howtocook-text",
      name: entry.localName,
      argumentsJson: JSON.stringify({ query: "西红柿炒鸡蛋" }),
    });
    return JSON.parse(message.content);
  } finally {
    await mcp.close();
  }
}

describe("HowToCook trusted configuration", () => {
  it("reads one private endpoint, references optional Bearer auth and allows only five read tools", () => {
    vi.stubEnv("HOWTOCOOK_MCP_URL", "  https://private.example.test/proxy/mcp  ");
    vi.stubEnv("HOWTOCOOK_MCP_TOKEN", "private-token");
    const config = createHowToCookMcpConfig();
    expect(config).toMatchObject({
      id: "howtocook",
      compactJsonText: true,
      maxTextChars: HOWTOCOOK_CONTENT_LIMITS.mcpTextChars,
      transport: {
        kind: "http",
        url: "https://private.example.test/proxy/mcp",
        tokenEnv: "HOWTOCOOK_MCP_TOKEN",
      },
    });
    expect(config.tools.map((tool) => tool.remoteName)).toEqual(
      howtocookRemoteTools.map((tool) => tool.name),
    );
    expect(config.tools.every((tool) => tool.effect === "read")).toBe(true);
    expect(JSON.stringify(config)).not.toContain("private-token");
  });

  it.each(["http://localhost:3000/mcp", "http://127.0.0.1:3000/mcp", "http://[::1]:3000/mcp"])(
    "permits local HTTP development: %s",
    (endpoint) => {
      vi.stubEnv("HOWTOCOOK_MCP_URL", endpoint);
      expect(createHowToCookMcpConfig().transport).toMatchObject({ allowInsecureLoopback: true });
    },
  );

  it.each([
    undefined,
    " ",
    "private-invalid-address",
    "http://remote.example.test/mcp",
    "https://user:secret@example.test/mcp",
    "https://example.test/mcp#secret",
    "https://example.test/sse",
    "https://example.test/health",
    "https://example.test/info",
  ])("rejects missing or incompatible endpoints without exposing their values: %j", (endpoint) => {
    vi.stubEnv("HOWTOCOOK_MCP_URL", endpoint);
    expect(() => createHowToCookMcpConfig()).toThrow("HOWTOCOOK_MCP_URL");
    try {
      createHowToCookMcpConfig();
    } catch (error) {
      if (endpoint?.trim()) expect(String(error)).not.toContain(endpoint);
    }
  });
});

describe("MCP JSON formatting budgets", () => {
  it.each([true, false])(
    "only compacts responses when trusted config opts in: %j",
    async (enabled) => {
      const pretty = JSON.stringify(howtocookLargeWeek, null, 2);
      expect(pretty.length).toBeGreaterThan(DEFAULT_CONTENT_LIMITS.mcpTextChars);
      expect(pretty.length).toBeLessThan(DEFAULT_CONTENT_LIMITS.mcpJsonInputChars);
      const result = await executeText(
        pretty,
        enabled,
        HOWTOCOOK_CONTENT_LIMITS.toolResultChars,
        DEFAULT_CONTENT_LIMITS.mcpTextChars,
      );
      if (enabled) {
        expect(result.ok).toBe(true);
        expect(result.data.text.length).toBeLessThan(DEFAULT_CONTENT_LIMITS.mcpTextChars);
        expect(JSON.parse(result.data.text)).toEqual(howtocookLargeWeek);
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "MCP_RESULT_TOO_LARGE" } });
      }
    },
  );

  it("preserves string whitespace, escapes, duplicate keys and exact numeric literals", async () => {
    const label = '  空格  和换行\n\\path "quote"  ';
    const raw = ` {\n "big": 9007199254740993, "zero": -0, "scale": 1e-400,\n "label": ${JSON.stringify(label)}, "same": 1, "same": 2\n } `;
    const expected = `{"big":9007199254740993,"zero":-0,"scale":1e-400,"label":${JSON.stringify(label)},"same":1,"same":2}`;
    const result = await executeText(raw);
    expect(result.data.text).toBe(expected);
  });

  it.each([false, true])(
    "preserves ordinary non-JSON text with compaction set to %j",
    async (enabled) => {
      const text = "plain  text\n  keep the indentation";
      expect((await executeText(text, enabled)).data.text).toBe(text);
    },
  );

  it("still applies the Executor serialization budget after compaction", async () => {
    const result = await executeText(JSON.stringify(howtocookLargeWeek, null, 2), true, 256);
    expect(result).toMatchObject({ ok: false, error: { code: "TOOL_RESULT_TRUNCATED" } });
  });

  it("passes a full weekly result above the former MCP and serialized Executor limits", async () => {
    const text = JSON.stringify(howtocookBigWeek, null, 2);
    expect(text.length).toBeGreaterThan(144_587);
    expect(JSON.stringify(howtocookBigWeek).length).toBeGreaterThan(
      DEFAULT_CONTENT_LIMITS.mcpTextChars,
    );
    const result = await executeText(text);
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.data.text)).toEqual(howtocookBigWeek);
    expect(JSON.stringify(result).length).toBeGreaterThan(DEFAULT_CONTENT_LIMITS.toolResultChars);
    expect(JSON.stringify(result).length).toBeLessThan(HOWTOCOOK_CONTENT_LIMITS.toolResultChars);
    const oldBudget = await executeText(text, true, DEFAULT_CONTENT_LIMITS.toolResultChars);
    expect(oldBudget).toMatchObject({ ok: false, error: { code: "TOOL_RESULT_TRUNCATED" } });
  });

  it.each([0, 1])(
    "accounts for escaping at the text boundary plus %i character pair(s)",
    async (extra) => {
      const text = JSON.stringify(
        '"'.repeat((HOWTOCOOK_CONTENT_LIMITS.mcpTextChars - 2) / 2 + extra),
      );
      const result = await executeText(text);
      if (extra === 0) {
        expect(text.length).toBe(HOWTOCOOK_CONTENT_LIMITS.mcpTextChars);
        expect(result.ok).toBe(true);
        expect(result.data.text).toBe(text);
        expect(JSON.stringify(result).length).toBeLessThan(
          HOWTOCOOK_CONTENT_LIMITS.toolResultChars,
        );
      } else {
        expect(result).toMatchObject({ ok: false, error: { code: "MCP_RESULT_TOO_LARGE" } });
      }
    },
  );
});

describe("HowToCook smoke through the real Harness, Policy and Executor (synthetic data)", () => {
  it("accepts a large formatted weekly plan and reports raw versus compact length without its body", async () => {
    const pretty = JSON.stringify(howtocookBigWeek, null, 2);
    mocks.callTool.mockImplementation(async (tool) => ({
      isError: false,
      content: [
        {
          type: "text",
          text:
            tool === "mcp_howtocook_getRecipeById"
              ? JSON.stringify(howtocookRecipe)
              : tool === "mcp_howtocook_whatToEat"
                ? JSON.stringify(howtocookDinner)
                : pretty,
        },
      ],
    }));
    await import("../scripts/howtocook-mcp-smoke.ts");
    expect(process.exitCode).toBeUndefined();
    const metadata = vi
      .mocked(console.log)
      .mock.calls.filter(([label]) => label === "[HowToCook] Result metadata:")
      .map(([, json]) => JSON.parse(json));
    expect(metadata[2]).toMatchObject({
      tool: "mcp_howtocook_recommendMeals",
      isError: false,
      contentTypes: ["text"],
      rawTextChars: pretty.length,
      rawTextLimit: DEFAULT_CONTENT_LIMITS.mcpJsonInputChars,
      compactTextLimit: HOWTOCOOK_CONTENT_LIMITS.mcpTextChars,
      toolResultLimit: HOWTOCOOK_CONTENT_LIMITS.toolResultChars,
    });
    expect(console.log).toHaveBeenCalledWith(
      `[HowToCook] mcp_howtocook_recommendMeals: PASS (${JSON.stringify(howtocookBigWeek).length} text characters)`,
    );
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain("synthetic-0");
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it("validates all five schemas and queries details, dinner and a full week over one connection", async () => {
    await import("../scripts/howtocook-mcp-smoke.ts");
    expect(process.exitCode).toBeUndefined();
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.callTool).toHaveBeenNthCalledWith(
      1,
      "mcp_howtocook_getRecipeById",
      { query: "西红柿炒鸡蛋" },
      expect.any(AbortSignal),
    );
    expect(mocks.callTool).toHaveBeenNthCalledWith(
      2,
      "mcp_howtocook_whatToEat",
      { peopleCount: 2 },
      expect.any(AbortSignal),
    );
    expect(mocks.callTool).toHaveBeenNthCalledWith(
      3,
      "mcp_howtocook_recommendMeals",
      { peopleCount: 2, allergies: ["虾"], avoidItems: ["香菜"] },
      expect.any(AbortSignal),
    );
    expect(mocks.callTool).toHaveBeenCalledTimes(3);
    expect(console.log).toHaveBeenCalledWith("[HowToCook] Approved schemas validated: 5");
    expect(console.log).toHaveBeenCalledWith("[HowToCook] Smoke test passed");
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each(["missing", "unsupported", "changed arguments"])(
    "rejects %s schemas before executing a remote tool",
    async (mode) => {
      mocks.listTools.mockResolvedValue(
        mode === "missing"
          ? howtocookRemoteTools.slice(1)
          : howtocookRemoteTools.map((tool) =>
              tool.name === "mcp_howtocook_getRecipeById"
                ? {
                    ...tool,
                    inputSchema:
                      mode === "unsupported"
                        ? { type: "object", properties: {}, oneOf: [] }
                        : {
                            type: "object",
                            properties: { id: { type: "string" } },
                            required: ["id"],
                          },
                  }
                : tool,
            ),
      );
      await import("../scripts/howtocook-mcp-smoke.ts");
      expect(process.exitCode).toBe(1);
      expect(mocks.callTool).not.toHaveBeenCalled();
      expect(mocks.close).toHaveBeenCalledOnce();
      expect(console.log).not.toHaveBeenCalledWith("[HowToCook] Smoke test passed");
    },
  );

  it.each([
    { error: "未找到匹配的菜谱" },
    { possibleMatches: [{ name: "番茄炒蛋" }] },
    { ...howtocookRecipe, ingredients: [], steps: [] },
  ])("does not mistake an ok MCP response with %j for valid recipe details", async (data) => {
    mocks.callTool.mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: JSON.stringify(data) }],
    });
    await import("../scripts/howtocook-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      "[HowToCook] MCP smoke test failed at: business data validation (mcp_howtocook_getRecipeById)",
    );
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("rejects an empty weekly plan after successful details and dinner calls", async () => {
    mocks.callTool.mockImplementation(async (tool) => ({
      isError: false,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            tool === "mcp_howtocook_getRecipeById"
              ? howtocookRecipe
              : tool === "mcp_howtocook_whatToEat"
                ? howtocookDinner
                : { weekdays: [], weekend: [] },
          ),
        },
      ],
    }));
    await import("../scripts/howtocook-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      "[HowToCook] MCP smoke test failed at: business data validation (mcp_howtocook_recommendMeals)",
    );
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each(["remote error", "oversized"])(
    "preserves the existing %s guard and cleanup",
    async (mode) => {
      mocks.callTool.mockResolvedValue({
        isError: mode === "remote error",
        content: [{ type: "text", text: "x".repeat(HOWTOCOOK_CONTENT_LIMITS.mcpTextChars + 1) }],
      });
      await import("../scripts/howtocook-mcp-smoke.ts");
      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        `[HowToCook] Tool error code: ${mode === "remote error" ? "MCP_REMOTE_TOOL_FAILED" : "MCP_RESULT_TOO_LARGE"}`,
      );
      expect(console.log).not.toHaveBeenCalledWith("[HowToCook] Smoke test passed");
      expect(mocks.close).toHaveBeenCalledOnce();
    },
  );

  it("rejects raw JSON over its input cap even if whitespace removal would make it small", async () => {
    mocks.callTool.mockResolvedValue({
      isError: false,
      content: [
        { type: "text", text: " ".repeat(DEFAULT_CONTENT_LIMITS.mcpJsonInputChars) + "{}" },
      ],
    });
    await import("../scripts/howtocook-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith("[HowToCook] Tool error code: MCP_RESULT_TOO_LARGE");
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each(["connection", "remote error", "content type"])(
    "keeps a private endpoint and Token out of %s diagnostics",
    async (failure) => {
      vi.stubEnv("HOWTOCOOK_MCP_TOKEN", "private-token");
      if (failure === "connection")
        mocks.connect.mockRejectedValue(
          new Error("https://private.example.test/mcp private-token"),
        );
      else
        mocks.callTool.mockResolvedValue({
          isError: failure === "remote error",
          content: [
            {
              type:
                failure === "content type"
                  ? "https://private.example.test/mcp private-token"
                  : "text",
              text: "https://private.example.test/mcp private-token",
            },
          ],
        });
      await import("../scripts/howtocook-mcp-smoke.ts");
      expect(process.exitCode).toBe(1);
      if (failure === "connection")
        expect(console.error).toHaveBeenCalledWith(
          "[HowToCook] MCP smoke test failed at: connection",
        );
      else
        expect(console.error).toHaveBeenCalledWith(
          `[HowToCook] Tool error code: ${failure === "remote error" ? "MCP_REMOTE_TOOL_FAILED" : "MCP_UNSUPPORTED_CONTENT"}`,
        );
      const logs = JSON.stringify([
        ...vi.mocked(console.log).mock.calls,
        ...vi.mocked(console.error).mock.calls,
      ]);
      expect(logs).not.toContain("private.example.test");
      expect(logs).not.toContain("private-token");
    },
  );
});
