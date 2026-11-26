import { describe, expect, it, vi } from "vitest";
import { AgentRuntime } from "../src/agent/runtime.ts";
import type { AgentMessage, ModelResponse, ToolCall } from "../src/agent/types.ts";
import type { AgentTraceEvent } from "../src/agent/trace.ts";
import type { LLMProvider } from "../src/llm/provider.ts";
import { SilverLifeSession } from "../src/app/session.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { createSearchToolsTool } from "../src/tools/discovery/search-tool.ts";
import { attachMcpToHarness } from "../src/mcp/harness.ts";
import { enableAmapGeocodeCache } from "../src/mcp/amap.ts";
import { WorkflowRegistry } from "../src/workflow/registry.ts";
import { WorkflowHandoff } from "../src/workflow/handoff.ts";
import { amapRemoteTools } from "./helpers/amap-catalog.ts";

const calls = (...calls: ToolCall[]): ModelResponse => ({ type: "tool_calls", calls });
const final = (content: string): ModelResponse => ({ type: "final", content });
const search = (): ModelResponse =>
  calls({ id: "search", name: "searchTools", argumentsJson: '{"query":"路线和地址解析"}' });

async function fixture() {
  // 真实目录 Schema + 合成响应，不连接外部服务。
  const names = ["maps_geo", "maps_direction_walking", "maps_direction_transit_integrated"];
  const registry = new ToolRegistry();
  const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => ({
    isError: false,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          name === "maps_geo"
            ? {
                return: [
                  {
                    formatted_address: args.address,
                    location: args.address === "北京站" ? "116.427,39.903" : "116.397,39.917",
                  },
                ],
              }
            : { route: { mode: name, origin: args.origin, destination: args.destination } },
        ),
      },
    ],
  }));
  const mcp = await attachMcpToHarness({
    registry,
    servers: [
      {
        id: "amap",
        transport: { kind: "stdio", command: "fake", args: [] },
        tools: names.map((remoteName) => ({
          remoteName,
          description: `演示 ${remoteName}`,
          effect: "read",
        })),
      },
    ],
    connector: async () => ({
      listTools: async () => amapRemoteTools.filter((tool) => names.includes(tool.name)),
      callTool,
      close: async () => {},
    }),
  });
  enableAmapGeocodeCache(registry, mcp.tools);
  registry.register(createSearchToolsTool());
  const name = (remote: string) => mcp.tools.find((tool) => tool.remoteName === remote)!.localName;
  const call = (id: string, remote: string, args: unknown): ToolCall => ({
    id,
    name: name(remote),
    argumentsJson: JSON.stringify(args),
  });
  const discover = vi.fn(async () => names.map(name));
  const events: AgentTraceEvent[] = [];
  const agent = (generate: LLMProvider["generate"]) =>
    new AgentRuntime({ generate }, registry, {
      policyEngine: new PolicyEngine([
        ...mcp.policyRules,
        { toolName: "searchTools", effect: "read" },
      ]),
      toolExposure: { discovery: { discover }, agenticSearch: { maxInitialTools: 0 } },
      onEvent: (event) => events.push(event),
    });
  const session = (runtime: AgentRuntime) =>
    new SilverLifeSession(runtime, new WorkflowRegistry(), new WorkflowHandoff());
  return { mcp, callTool, name, call, discover, events, agent, session };
}

function coordinates(messages: AgentMessage[]): string[] {
  return messages
    .filter((message) => message.role === "tool")
    .flatMap((message) => {
      const payload = JSON.parse(message.content);
      if (payload.data?.toolName !== "maps_geo") return [];
      return [JSON.parse(payload.data.text).return[0].location as string];
    });
}

describe("Session tool reuse", () => {
  it.each([
    '{"return":[]}',
    '{"status":"0","return":[{"location":"116.427,39.903"}]}',
    '{"return":[{"location":"999,999"}]}',
    "Service unavailable",
  ])("does not cache unusable geocoding text: %s", async (text) => {
    const f = await fixture();
    f.callTool.mockResolvedValueOnce({ isError: false, content: [{ type: "text", text }] });
    const script = [
      search(),
      calls(f.call("geo1", "maps_geo", { address: "北京站", city: "北京市" })),
      final("first"),
      calls(f.call("geo2", "maps_geo", { address: "北京站", city: "北京市" })),
      final("second"),
    ];
    const session = f.session(f.agent(async () => script.shift()!));
    try {
      await session.handle("查询地址");
      await session.handle("再试一次");
      expect(f.callTool).toHaveBeenCalledTimes(2);
      expect(f.events.some((event) => event.type === "tool_finished" && event.cached)).toBe(false);
    } finally {
      await f.mcp.close();
    }
  });

  it("switches from walking to transit in two model requests without searching or geocoding again", async () => {
    const f = await fixture();
    let round = 0;
    const runtime = f.agent(async (messages, tools) => {
      const input = messages.filter((message) => message.role === "user").at(-1)!.content;
      if (input === "改为公交") {
        // 公交工具上轮只加载过，没有执行过；新轮第一条请求就必须可用。
        expect(
          tools.some((tool) => tool.name === f.name("maps_direction_transit_integrated")),
        ).toBe(true);
        if (round++ === 4) {
          const [origin, destination] = coordinates(messages);
          return calls(
            f.call("bus", "maps_direction_transit_integrated", {
              origin,
              destination,
              city: "北京市",
              cityd: "北京市",
            }),
          );
        }
        return final("演示公交结果");
      }
      switch (++round) {
        case 1:
          expect(tools.map((tool) => tool.name)).toEqual(["searchTools"]);
          return search();
        case 2:
          return calls(
            f.call("start", "maps_geo", { address: "北京站", city: "北京市" }),
            f.call("end", "maps_geo", { address: "故宫", city: "北京市" }),
          );
        case 3: {
          const [origin, destination] = coordinates(messages);
          return calls(f.call("walk", "maps_direction_walking", { origin, destination }));
        }
        default:
          return final("演示步行结果");
      }
    });
    const session = f.session(runtime);
    try {
      expect((await session.handle("北京站到故宫步行")).status).toBe("completed");
      expect((await session.handle("改为公交")).status).toBe("completed");
      expect(session.getAgentRuns().map((run) => [run.modelCalls, run.toolCalls])).toEqual([
        [4, 4],
        [2, 1],
      ]);
      expect(f.discover).toHaveBeenCalledOnce();
      expect(f.callTool.mock.calls.map(([name]) => name)).toEqual([
        "maps_geo",
        "maps_geo",
        "maps_direction_walking",
        "maps_direction_transit_integrated",
      ]);
      expect(f.callTool).toHaveBeenLastCalledWith(
        "maps_direction_transit_integrated",
        {
          origin: "116.427,39.903",
          destination: "116.397,39.917",
          city: "北京市",
          cityd: "北京市",
        },
        expect.any(AbortSignal),
      );
    } finally {
      await f.mcp.close();
    }
  });

  it("caches repeated geocoding only within a Session and clears it on refresh and reset", async () => {
    const f = await fixture();
    let id = 0;
    const runtime = f.agent(async (messages, tools) => {
      if (!tools.some((tool) => tool.name === f.name("maps_geo"))) return search();
      const current = messages.slice(
        messages.map((message) => message.role).lastIndexOf("user") + 1,
      );
      if (
        !current.some((message) => message.role === "tool" && message.name === f.name("maps_geo"))
      ) {
        return calls(f.call(`geo-${++id}`, "maps_geo", { city: "北京市", address: "北京站" }));
      }
      return final("坐标已取得");
    });
    const session = f.session(runtime);
    try {
      await session.handle("解析北京站");
      await session.handle("再用同一坐标");
      expect(f.callTool).toHaveBeenCalledTimes(1);
      expect(
        f.events.some((event) => event.type === "tool_finished" && event.cached === true),
      ).toBe(true);
      await session.handle("刷新北京站坐标");
      expect(f.callTool).toHaveBeenCalledTimes(2);
      await f.session(runtime).handle("另一个会话解析北京站");
      expect(f.callTool).toHaveBeenCalledTimes(3);
      await session.reset();
      await session.handle("重置后解析北京站");
      expect(f.callTool).toHaveBeenCalledTimes(4);
      expect(f.discover).toHaveBeenCalledTimes(3);
    } finally {
      await f.mcp.close();
    }
  });
});
