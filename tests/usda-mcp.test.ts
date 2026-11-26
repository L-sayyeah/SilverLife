import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Compile } from "typebox/compile";
import { createUsdaMcpConfig } from "../src/mcp/usda.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { toToolParameters } from "../src/mcp/schema.ts";
import type { McpConnector, McpPeer } from "../src/mcp/types.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";
import {
  usdaRemoteTools,
  usdaSearchText,
  usdaDetailText,
  usdaComparisonText,
} from "./helpers/usda-fixture.ts";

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
  vi.stubEnv("USDA_MCP_URL", "https://usda.example.test/mcp");
  vi.stubEnv("USDA_MCP_TOKEN", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.listTools.mockResolvedValue(usdaRemoteTools);
  mocks.callTool.mockImplementation(async (name, args) => ({
    isError: false,
    content: [
      {
        type: "text",
        text:
          name === "usda_search_foods"
            ? usdaSearchText(args.query === "banana raw" ? 101 : 102)
            : name === "usda_get_food"
              ? usdaDetailText
              : usdaComparisonText,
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

describe("USDA configuration and tool constraints", () => {
  it("approves only three read tools and references optional auth without copying its secret", () => {
    vi.stubEnv("USDA_MCP_TOKEN", "private-usda-token");
    const config = createUsdaMcpConfig();
    expect(config.transport).toEqual({
      kind: "http",
      url: "https://usda.example.test/mcp",
      tokenEnv: "USDA_MCP_TOKEN",
    });
    expect(config.tools.map((tool) => tool.remoteName)).toEqual([
      "usda_search_foods",
      "usda_get_food",
      "usda_compare_foods",
    ]);
    expect(config.tools.every((tool) => tool.effect === "read")).toBe(true);
    expect(JSON.stringify(config)).not.toContain("private-usda-token");
  });

  it.each([
    undefined,
    " ",
    "invalid-url",
    "http://remote.example.test/mcp",
    "https://user:secret@example.test/mcp",
    "https://example.test/mcp#secret",
    "https://example.test/sse",
  ])("rejects invalid configured endpoints: %j", (endpoint) => {
    vi.stubEnv("USDA_MCP_URL", endpoint);
    expect(() => createUsdaMcpConfig()).toThrow("USDA_MCP_URL");
  });

  it("allows explicit loopback HTTP for a self-hosted server", () => {
    vi.stubEnv("USDA_MCP_URL", "http://127.0.0.1:3010/mcp");
    expect(createUsdaMcpConfig().transport).toMatchObject({ allowInsecureLoopback: true });
  });

  it.each([
    {
      name: "usda_search_foods",
      valid: { query: "banana raw" },
      invalid: [
        {},
        { query: "" },
        { query: "banana", pageSize: 51 },
        { query: "banana", pageSize: 0 },
        { query: "banana", dataType: ["invented"] },
      ],
    },
    {
      name: "usda_get_food",
      valid: { fdcId: 101, quantity: 0.5, unit: "g" },
      invalid: [
        { fdcId: 0 },
        { fdcId: "101" },
        { fdcId: 101, quantity: 0 },
        { fdcId: 101, quantity: -1 },
        { fdcId: 101, nutrients: [0] },
      ],
    },
    {
      name: "usda_compare_foods",
      valid: { fdcIds: [101, 102] },
      invalid: [
        { fdcIds: [101] },
        { fdcIds: [1, 2, 3, 4, 5, 6] },
        { fdcIds: [101, -1] },
        { fdcIds: [101, 102], quantity: 0 },
        { fdcIds: [101, 102], unit: "serving" },
        { fdcIds: [101, 102], extra: true },
      ],
    },
  ])("preserves captured 2020-12 constraints for $name", ({ name, valid, invalid }) => {
    const remote = usdaRemoteTools.find((tool) => tool.name === name)!;
    const schema = toToolParameters(remote.inputSchema);
    const validator = Compile(schema);
    const before = structuredClone(valid);
    expect(validator.Check(valid)).toBe(true);
    expect(valid).toEqual(before); // optional defaults are still handled remotely
    for (const args of invalid) expect(validator.Check(args)).toBe(false);
    expect(JSON.stringify(schema)).not.toContain("default");
  });

  it("keeps Policy mandatory and never registers the two excluded tools", async () => {
    const registry = new ToolRegistry();
    const mcp = await attachMcpToHarness({ registry, servers: [createUsdaMcpConfig()] });
    try {
      expect(mcp.tools).toHaveLength(3);
      expect(mcp.policyRules).toHaveLength(3);
      const call = {
        id: "usda-denied",
        name: mcp.tools[0]!.localName,
        argumentsJson: '{"query":"banana"}',
      };
      const denied = await new ToolExecutor(registry).execute(call);
      expect(JSON.parse(denied.content)).toMatchObject({
        ok: false,
        error: { code: "POLICY_UNDECLARED_TOOL" },
      });
      expect(mocks.callTool).not.toHaveBeenCalled();
      expect(
        mcp.tools.some((tool) =>
          ["usda_get_foods", "usda_list_nutrients"].includes(tool.remoteName),
        ),
      ).toBe(false);
      const executor = new ToolExecutor(registry, {
        policyEngine: new PolicyEngine(mcp.policyRules),
      });
      const invalid = await executor.execute({
        id: "usda-zero-quantity",
        name: mcp.tools.find((tool) => tool.remoteName === "usda_get_food")!.localName,
        argumentsJson: JSON.stringify({ fdcId: 101, quantity: 0, unit: "g" }),
      });
      expect(JSON.parse(invalid.content).ok).toBe(false);
      expect(mocks.callTool).not.toHaveBeenCalled();
    } finally {
      await mcp.close();
    }
    expect(mocks.close).toHaveBeenCalledOnce();
  });
});

describe("USDA smoke command with synthetic results", () => {
  it("uses discovered IDs through the real Policy and Executor for details and comparison", async () => {
    await import("../scripts/usda-mcp-smoke.ts");
    expect(process.exitCode).toBeUndefined();
    expect(mocks.callTool).toHaveBeenCalledTimes(4);
    expect(mocks.callTool).toHaveBeenNthCalledWith(
      3,
      "usda_get_food",
      { fdcId: 101, nutrients: [1003, 1008], quantity: 200, unit: "g" },
      expect.any(AbortSignal),
    );
    expect(mocks.callTool).toHaveBeenNthCalledWith(
      4,
      "usda_compare_foods",
      { fdcIds: [101, 102], nutrients: [1003, 1008], quantity: 100, unit: "g" },
      expect.any(AbortSignal),
    );
    expect(console.log).toHaveBeenCalledWith("[USDA] Approved schemas validated: 3");
    expect(console.log).toHaveBeenCalledWith("[USDA] Smoke test passed");
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each(["200g", "200.00g"])("accepts equivalent numeric gram basis %s", async (basis) => {
    mocks.callTool.mockImplementation(async (name, args) => ({
      isError: false,
      content: [
        {
          type: "text",
          text:
            name === "usda_search_foods"
              ? usdaSearchText(args.query === "banana raw" ? 101 : 102)
              : name === "usda_get_food"
                ? usdaDetailText.replace("200.0g", basis)
                : usdaComparisonText.replace("100.0g", basis.replace("200", "100")),
        },
      ],
    }));
    await import("../scripts/usda-mcp-smoke.ts");
    expect(process.exitCode).not.toBe(1);
    expect(console.log).toHaveBeenCalledWith("[USDA] Smoke test passed");
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each(["200 g (201g)", "200 kg (200g)", "201 g (200g)"])(
    "rejects incompatible detail basis %s",
    async (basis) => {
      mocks.callTool.mockImplementation(async (name, args) => ({
        isError: false,
        content: [
          {
            type: "text",
            text:
              name === "usda_search_foods"
                ? usdaSearchText(args.query === "banana raw" ? 101 : 102)
                : usdaDetailText.replace("200 g (200.0g)", basis),
          },
        ],
      }));
      await import("../scripts/usda-mcp-smoke.ts");
      expect(process.exitCode).toBe(1);
      expect(console.log).not.toHaveBeenCalledWith("[USDA] Smoke test passed");
      expect(mocks.close).toHaveBeenCalledOnce();
    },
  );

  it("fails discovery and closes the connection if an approved tool disappears", async () => {
    mocks.listTools.mockResolvedValue(usdaRemoteTools.slice(1));
    await import("../scripts/usda-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(mocks.callTool).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each([
    "empty search",
    "missing nutrient",
    "missing food",
    "wrong basis",
    "remote error",
    "oversized",
  ])("does not report PASS for %s and closes the connection", async (mode) => {
    if (mode === "empty search")
      mocks.callTool.mockResolvedValue({
        isError: false,
        content: [{ type: "text", text: "No results" }],
      });
    else if (mode === "remote error" || mode === "oversized")
      mocks.callTool.mockResolvedValue({
        isError: mode === "remote error",
        content: [{ type: "text", text: "x".repeat(DEFAULT_CONTENT_LIMITS.mcpTextChars + 1) }],
      });
    else
      mocks.callTool.mockImplementation(async (name, args) => ({
        isError: false,
        content: [
          {
            type: "text",
            text:
              name === "usda_search_foods"
                ? usdaSearchText(args.query === "banana raw" ? 101 : 102)
                : name === "usda_get_food"
                  ? usdaDetailText
                  : mode === "missing nutrient"
                    ? usdaComparisonText.replace("| 1 | 2 |", "| — | — |")
                    : mode === "missing food"
                      ? usdaComparisonText.replace("(FDC ID: 102, type:", "(FDC ID: 999, type:")
                      : usdaComparisonText.replace("100.0g", "200.0g"),
          },
        ],
      }));
    await import("../scripts/usda-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalledWith("[USDA] Smoke test passed");
    expect(mocks.close).toHaveBeenCalledOnce();
  });
});
