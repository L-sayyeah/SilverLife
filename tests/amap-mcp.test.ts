import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Compile } from "typebox/compile";

import { createAmapMcpConfig } from "../src/mcp/amap.ts";
import { toToolParameters } from "../src/mcp/schema.ts";
import type { McpConnector, McpPeer, McpRemoteResult } from "../src/mcp/types.ts";
import { amapWeatherSchema, amapWeatherText } from "./helpers/amap-fixture.ts";
import { amapRemoteTools } from "./helpers/amap-catalog.ts";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";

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
  vi.stubEnv("AMAP_MAPS_API_KEY", "test-amap-key");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.listTools.mockResolvedValue(amapRemoteTools);
  mocks.callTool.mockResolvedValue({
    isError: false,
    content: [{ type: "text", text: amapWeatherText }],
  });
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

describe("Amap trusted configuration", () => {
  it("preserves the captured schema's required city and string constraint", () => {
    const validator = Compile(toToolParameters(amapWeatherSchema));
    expect(validator.Check({ city: "北京市" })).toBe(true);
    expect(validator.Check({ city: "110000" })).toBe(true);
    expect(validator.Check({})).toBe(false);
    expect(validator.Check({ city: 110000 })).toBe(false);
  });

  it.each([undefined, "", "  "])("requires a nonblank Key: %j", (key) => {
    vi.stubEnv("AMAP_MAPS_API_KEY", key);
    expect(() => createAmapMcpConfig()).toThrow("AMAP_MAPS_API_KEY");
  });

  it("uses the official HTTPS endpoint with an encoded Key and approves ten read tools including selected place details", () => {
    vi.stubEnv("AMAP_MAPS_API_KEY", "  fake&key=+?  ");
    const config = createAmapMcpConfig();
    expect(config.id).toBe("amap");
    expect(config.transport.kind).toBe("http");
    if (config.transport.kind !== "http") throw new Error("Expected HTTP");
    const url = new URL(config.transport.url);
    expect(url.origin + url.pathname).toBe("https://mcp.amap.com/mcp");
    expect([...url.searchParams]).toEqual([["key", "fake&key=+?"]]);
    expect(config.transport.tokenEnv).toBeUndefined();
    expect(config.tools.map((tool) => tool.remoteName)).toEqual([
      "maps_weather",
      "maps_ip_location",
      "maps_geo",
      "maps_direction_driving",
      "maps_direction_bicycling",
      "maps_direction_walking",
      "maps_direction_transit_integrated",
      "maps_text_search",
      "maps_search_detail",
      "maps_around_search",
    ]);
    expect(config.tools.every((tool) => tool.effect === "read" && tool.description.trim())).toBe(
      true,
    );
  });
});

describe("Amap smoke through the real harness and executor (offline captured fixture)", () => {
  it("validates the captured schema and full four-day result within existing budgets", async () => {
    await import("../scripts/amap-mcp-smoke.ts");
    expect(process.exitCode).toBeUndefined();
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.callTool).toHaveBeenCalledExactlyOnceWith(
      "maps_weather",
      { city: "北京市" },
      expect.any(AbortSignal),
    );
    const output = vi
      .mocked(console.log)
      .mock.calls.find(([label]) => label === "[AMAP] Executor result:");
    expect(JSON.parse(output![1])).toMatchObject({
      ok: true,
      data: { source: "mcp", serverId: "amap", toolName: "maps_weather", text: amapWeatherText },
    });
    expect(console.log).toHaveBeenCalledWith("[AMAP] Smoke test passed");
    expect(console.log).toHaveBeenCalledWith("[AMAP] Approved schemas validated:", 10);
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each(["missing", "unsupported", "changed arguments"])(
    "rejects %s schemas before a remote call",
    async (mode) => {
      mocks.listTools.mockResolvedValue(
        mode === "missing"
          ? amapRemoteTools.filter((tool) => tool.name !== "maps_weather")
          : amapRemoteTools.map((tool) =>
              tool.name === "maps_weather"
                ? {
                    ...tool,
                    inputSchema:
                      mode === "unsupported"
                        ? { ...amapWeatherSchema, allOf: [] }
                        : {
                            type: "object",
                            properties: { city: { type: "number" } },
                            required: ["city"],
                          },
                  }
                : tool,
            ),
      );
      await import("../scripts/amap-mcp-smoke.ts");
      expect(process.exitCode).toBe(1);
      expect(mocks.callTool).not.toHaveBeenCalled();
      expect(console.log).not.toHaveBeenCalledWith("[AMAP] Smoke test passed");
      expect(mocks.close).toHaveBeenCalledOnce();
      if (mode === "changed arguments") {
        expect(console.error).toHaveBeenCalledWith(
          "[AMAP] MCP smoke test failed at: policy and arguments",
        );
      }
    },
  );

  it("identifies a failing non-weather schema before any business tool call", async () => {
    mocks.listTools.mockResolvedValue(
      amapRemoteTools.map((tool) =>
        tool.name === "maps_text_search"
          ? {
              ...tool,
              inputSchema: { ...tool.inputSchema, oneOf: [] },
            }
          : tool,
      ),
    );
    await import("../scripts/amap-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      "[AMAP] MCP smoke test failed at: schema validation (maps_text_search)",
    );
    const diagnostic = vi
      .mocked(console.log)
      .mock.calls.find(([label]) => label === "[AMAP] Schema validation error:");
    expect(JSON.parse(diagnostic![1])).toEqual({
      tool: "maps_text_search",
      reason: "Unsupported MCP schema keyword: oneOf",
    });
    expect(mocks.callTool).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each<{ label: string; result: McpRemoteResult }>([
    {
      label: "remote error",
      result: { isError: true, content: [{ type: "text", text: "INVALID_USER_KEY" }] },
    },
    { label: "unsupported content", result: { isError: false, content: [{ type: "image" }] } },
    {
      label: "over budget",
      result: {
        isError: false,
        content: [{ type: "text", text: "x".repeat(DEFAULT_CONTENT_LIMITS.mcpTextChars + 1) }],
      },
    },
    {
      label: "empty forecasts",
      result: {
        isError: false,
        content: [{ type: "text", text: '{"city":"北京市","forecasts":[]}' }],
      },
    },
    {
      label: "business error without isError",
      result: {
        isError: false,
        content: [{ type: "text", text: '{"status":"0","info":"INVALID_USER_KEY"}' }],
      },
    },
    {
      label: "non-JSON text",
      result: {
        isError: false,
        content: [{ type: "text", text: "Service temporarily unavailable" }],
      },
    },
  ])("fails for $label and always closes the connection", async ({ result }) => {
    mocks.callTool.mockResolvedValue(result);
    await import("../scripts/amap-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(console.log).not.toHaveBeenCalledWith("[AMAP] Smoke test passed");
    expect(mocks.callTool).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("redacts a Key echoed in remote data", async () => {
    const key = 'fake&key="value"';
    vi.stubEnv("AMAP_MAPS_API_KEY", key);
    mocks.callTool.mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ key, encoded: encodeURIComponent(key) }) }],
    });
    await import("../scripts/amap-mcp-smoke.ts");
    const output = vi
      .mocked(console.log)
      .mock.calls.map((args) => args.join(" "))
      .join("\n");
    expect(output).toContain("[REDACTED]");
    expect(output).not.toContain("fake&key");
    expect(output).not.toContain(key);
    expect(output).not.toContain(encodeURIComponent(key));
    expect(output).not.toContain(JSON.stringify(key).slice(1, -1));
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("reports a missing Key without attempting a connection", async () => {
    vi.stubEnv("AMAP_MAPS_API_KEY", "");
    await import("../scripts/amap-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith("[AMAP] MCP smoke test failed at: configuration");
  });

  it("does not expose connection errors containing the credential URL", async () => {
    mocks.connect.mockRejectedValue(new Error("https://mcp.amap.com/mcp?key=test-amap-key"));
    await import("../scripts/amap-mcp-smoke.ts");
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      "[AMAP] MCP smoke test failed at: connection",
    );
  });
});
