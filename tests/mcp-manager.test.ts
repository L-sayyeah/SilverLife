import { describe, expect, it, vi } from "vitest";

import { McpManager } from "../src/mcp/manager.ts";

import { toToolParameters } from "../src/mcp/schema.ts";
import { Compile } from "typebox/compile";
import { amapRemoteTools } from "./helpers/amap-catalog.ts";
import { DEFAULT_CONTENT_LIMITS } from "../src/config/limits.ts";

import type { McpConnector, McpPeer, McpServerConfig } from "../src/mcp/types.ts";

function createConfig(id: string, tools: McpServerConfig["tools"]): McpServerConfig {
  return {
    id,
    transport: {
      kind: "stdio",
      command: "fake-server",
      args: [],
    },
    tools,
  };
}

const echoRule = {
  remoteName: "echo",
  description: "Echo a message",
  effect: "read" as const,
};

const echoSchema = {
  type: "object",
  properties: {
    message: {
      type: "string",
      minLength: 1,
    },
  },
  required: ["message"],
  additionalProperties: false,
};

describe("MCP-2 / MCP-3", () => {
  it.each([0, -1, 1.5, NaN, Infinity, DEFAULT_CONTENT_LIMITS.mcpJsonInputChars + 1])(
    "rejects invalid trusted text budgets before connecting: %j",
    async (maxTextChars) => {
      const connector = vi.fn<McpConnector>();
      const manager = new McpManager(connector);
      await expect(
        manager.connectAll([{ ...createConfig("demo", [echoRule]), maxTextChars }]),
      ).rejects.toThrow("Invalid MCP text budget");
      expect(connector).not.toHaveBeenCalled();
    },
  );

  it("accepts captured Amap defaults without filling arguments or relaxing type and required constraints", () => {
    for (const name of ["maps_text_search", "maps_around_search"]) {
      const remote = amapRemoteTools.find((tool) => tool.name === name)!;
      const original = structuredClone(remote.inputSchema);
      const parameters = toToolParameters(remote.inputSchema);
      const validator = Compile(parameters);
      const args =
        name === "maps_text_search"
          ? { keywords: "餐厅" }
          : { keywords: "餐厅", location: "116.4,39.9" };
      const before = structuredClone(args);
      expect(validator.Check(args)).toBe(true);
      expect(args).toEqual(before);
      expect(remote.inputSchema).toEqual(original);
      expect(validator.Check({})).toBe(false);
      if (name === "maps_text_search") {
        expect(validator.Check({ ...args, citylimit: false })).toBe(true);
        expect(validator.Check({ ...args, citylimit: "false" })).toBe(false);
      } else {
        expect(validator.Check({ ...args, strategy: 0 })).toBe(true);
        expect(validator.Check({ ...args, strategy: "0" })).toBe(false);
        expect(validator.Check({ ...args, strategy: 0.5 })).toBe(false);
      }
      expect(JSON.stringify(parameters)).not.toContain('"default"');
    }
  });

  it("does not satisfy required properties from defaults and still rejects unsupported constraints", () => {
    const schema = {
      type: "object",
      properties: { value: { type: "integer", default: 0, minimum: 0, maximum: 10 } },
      required: ["value"],
      additionalProperties: false,
    };
    const validator = Compile(toToolParameters(schema));
    expect(validator.Check({})).toBe(false);
    expect(validator.Check({ value: 0 })).toBe(true);
    expect(validator.Check({ value: -1 })).toBe(false);
    expect(validator.Check({ value: 11 })).toBe(false);
    expect(validator.Check({ value: 1, extra: true })).toBe(false);
    expect(() =>
      toToolParameters({
        ...schema,
        properties: {
          value: { type: "string", default: "", pattern: ".*" },
        },
      }),
    ).toThrow("Unsupported MCP schema keyword: pattern");
  });

  it("accepts the SDK draft-07 declaration while preserving argument validation", () => {
    const parameters = toToolParameters({
      ...echoSchema,
      $schema: "http://json-schema.org/draft-07/schema#",
    });
    const validator = Compile(parameters);
    expect(validator.Check({ message: "hello" })).toBe(true);
    expect(validator.Check({})).toBe(false);
    expect(validator.Check({ message: "" })).toBe(false);
    expect(validator.Check({ message: "hello", extra: true })).toBe(false);
  });

  it.each(["https://example.com/unknown-dialect", 42])(
    "rejects unsupported schema dialect %j",
    (dialect) => {
      expect(() => toToolParameters({ ...echoSchema, $schema: dialect })).toThrow(
        "Unsupported MCP schema dialect",
      );
    },
  );

  it("preserves exclusive numeric bounds in the supported 2020-12 subset", () => {
    const validator = Compile(
      toToolParameters({
        type: "object",
        properties: { quantity: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 10 } },
        required: ["quantity"],
        $schema: "https://json-schema.org/draft/2020-12/schema",
      }),
    );
    for (const quantity of [0.1, 1, 9.9]) expect(validator.Check({ quantity })).toBe(true);
    for (const quantity of [-1, 0, 10, 11]) expect(validator.Check({ quantity })).toBe(false);
  });

  it.each([
    { exclusiveMinimum: true },
    { exclusiveMaximum: "10" },
    { exclusiveMinimum: NaN },
    { exclusiveMaximum: Infinity },
    { exclusiveMinimum: 1, maximum: 1 },
    { minimum: 1, exclusiveMaximum: 1 },
    { exclusiveMinimum: 10, exclusiveMaximum: 1 },
  ])("rejects malformed or contradictory numeric bounds: %j", (bounds) => {
    expect(() =>
      toToolParameters({
        type: "object",
        properties: { quantity: { type: "number", ...bounds } },
      }),
    ).toThrow("numeric bound");
  });

  it("still rejects unsupported 2020-12 validation keywords", () => {
    expect(() =>
      toToolParameters({
        ...echoSchema,
        $schema: "https://json-schema.org/draft/2020-12/schema",
        unevaluatedProperties: false,
      }),
    ).toThrow("Unsupported MCP schema keyword: unevaluatedProperties");
  });
  it("allows two servers with the same remote tool name", async () => {
    const calls: string[] = [];

    const connector: McpConnector = async (config) => ({
      async listTools() {
        return [
          {
            name: "echo",
            inputSchema: echoSchema,
          },
        ];
      },

      async callTool(name, args) {
        calls.push(`${config.id}:${name}:${String(args.message)}`);

        return {
          isError: false,
          content: [
            {
              type: "text",
              text: String(args.message),
            },
          ],
        };
      },

      async close() {},
    });

    const manager = new McpManager(connector);

    const reports = await manager.connectAll([
      createConfig("alpha", [echoRule]),
      createConfig("beta", [echoRule]),
    ]);

    expect(reports.map((r) => r.status)).toEqual(["ready", "ready"]);

    const tools = manager.listTools();

    expect(tools).toHaveLength(2);

    expect(tools[0]?.localName).not.toBe(tools[1]?.localName);

    await manager.callTool(tools[0]!.localName, { message: "hello" });

    expect(calls).toEqual(["alpha:echo:hello"]);

    await manager.close();
  });

  it("does not expose unapproved remote tools", async () => {
    const remoteCall = vi.fn(async () => ({
      isError: false,
      content: [],
    }));

    const peer: McpPeer = {
      async listTools() {
        return [
          {
            name: "echo",
            inputSchema: echoSchema,
          },
          {
            name: "delete_all",
            inputSchema: {
              type: "object",
              properties: {},
            },
          },
        ];
      },

      callTool: remoteCall,

      async close() {},
    };

    const manager = new McpManager(async () => peer);

    await manager.connectAll([createConfig("alpha", [echoRule])]);

    expect(manager.listTools()).toHaveLength(1);

    await expect(manager.callTool("mcp_alpha_delete_all", {})).rejects.toThrow(
      "MCP_TOOL_NOT_APPROVED",
    );

    expect(remoteCall).not.toHaveBeenCalled();

    await manager.close();
  });

  it("rejects unsupported remote schemas", async () => {
    const close = vi.fn(async () => undefined);

    const manager = new McpManager(async () => ({
      async listTools() {
        return [
          {
            name: "echo",
            inputSchema: {
              type: "object",
              properties: {},
              oneOf: [{ type: "object" }],
            },
          },
        ];
      },

      async callTool() {
        return {
          isError: false,
          content: [],
        };
      },

      close,
    }));

    const reports = await manager.connectAll([createConfig("alpha", [echoRule])]);

    expect(reports[0]?.status).toBe("failed");

    expect(manager.listTools()).toEqual([]);

    expect(close).toHaveBeenCalledOnce();
  });

  it("freezes the tool catalog after initialization", async () => {
    const manager = new McpManager(async () => ({
      async listTools() {
        return [];
      },

      async callTool() {
        return {
          isError: false,
          content: [],
        };
      },

      async close() {},
    }));

    await manager.connectAll([]);

    await expect(manager.connectAll([])).rejects.toThrow("frozen");
  });

  it("rejects unsupported schema keywords", () => {
    expect(() =>
      toToolParameters({
        type: "object",
        properties: {
          value: {
            type: "string",
            pattern: ".*",
          },
        },
      }),
    ).toThrow("Unsupported MCP schema keyword");
  });
});
