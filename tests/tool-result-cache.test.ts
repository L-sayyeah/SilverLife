import Type from "typebox";
import { describe, expect, it, vi } from "vitest";
import { ToolRegistry, defineTool } from "../src/tools/registry.ts";
import { ToolExecutor } from "../src/tools/executor.ts";
import { ToolResultCache } from "../src/tools/result-cache.ts";
import { PolicyEngine } from "../src/policy/engine.ts";

type LocationData = { location: string; padding: string };

function fixture() {
  let now = 1000;
  const cache = new ToolResultCache(() => now);
  const registry = new ToolRegistry();
  const execute = vi.fn<() => LocationData | Promise<LocationData>>(() => ({
    location: "116.427,39.903",
    padding: "",
  }));
  const tool = defineTool({
    name: "locate",
    description: "演示坐标查询",
    parameters: Type.Object({ address: Type.String(), city: Type.String() }),
    execute,
  });
  tool.resultCache = { ttlMs: 1000, shouldCache: () => true };
  registry.register(tool);
  const executor = new ToolExecutor(registry, {
    policyEngine: new PolicyEngine([{ toolName: tool.name, effect: "read" }]),
  });
  const call = (id: string, args: unknown = { address: "北京站", city: "北京市" }) => ({
    id,
    name: tool.name,
    argumentsJson: JSON.stringify(args),
  });
  return {
    cache,
    registry,
    execute,
    tool,
    executor,
    call,
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe("Opt-in session read cache", () => {
  it("matches reordered keys, preserves new call IDs, separates cities and expires entries", async () => {
    const f = fixture();
    await f.executor.execute(f.call("first"), { resultCache: f.cache });
    const hit = vi.fn();
    const message = await f.executor.execute(
      f.call("second", { city: "北京市", address: "北京站" }),
      { resultCache: f.cache, onCacheHit: hit },
    );
    expect(message.toolCallId).toBe("second");
    expect(JSON.parse(message.content).data.location).toBe("116.427,39.903");
    expect(hit).toHaveBeenCalledOnce();
    expect(f.execute).toHaveBeenCalledOnce();
    await f.executor.execute(f.call("other-city", { city: "其他城市", address: "北京站" }), {
      resultCache: f.cache,
    });
    expect(f.execute).toHaveBeenCalledTimes(2);
    f.setNow(2001);
    await f.executor.execute(f.call("expired"), { resultCache: f.cache });
    expect(f.execute).toHaveBeenCalledTimes(3);
  });

  it("checks current Policy and write approval before considering cached data", async () => {
    const f = fixture();
    await f.executor.execute(f.call("read"), { resultCache: f.cache });
    const denied = new ToolExecutor(f.registry, {
      policyEngine: new PolicyEngine([{ toolName: "locate", effect: "read", enabled: false }]),
    });
    expect(
      JSON.parse((await denied.execute(f.call("blocked"), { resultCache: f.cache })).content).error
        .code,
    ).toBe("POLICY_TOOL_DISABLED");
    expect(f.execute).toHaveBeenCalledOnce();
    const approvalHandler = vi.fn(async () => true);
    const write = new ToolExecutor(f.registry, {
      approvalHandler,
      policyEngine: new PolicyEngine([{ toolName: "locate", effect: "write" }]),
    });
    await write.execute(f.call("write1"), { resultCache: f.cache });
    await write.execute(f.call("write2"), { resultCache: f.cache });
    expect(approvalHandler).toHaveBeenCalledTimes(2);
    expect(f.execute).toHaveBeenCalledTimes(3);
  });

  it("validates the current Schema and invalidates results after Schema changes", async () => {
    const f = fixture();
    await f.executor.execute(f.call("first"), { resultCache: f.cache });
    f.tool.parameters = Type.Object({ address: Type.Integer(), city: Type.String() });
    expect(
      JSON.parse((await f.executor.execute(f.call("invalid"), { resultCache: f.cache })).content)
        .error.code,
    ).toBe("INVALID_ARGUMENTS");
    expect(f.execute).toHaveBeenCalledOnce();
    f.tool.parameters = Type.Object({
      address: Type.String(),
      city: Type.String(),
      extra: Type.Optional(Type.String()),
    });
    await f.executor.execute(f.call("changed-schema"), { resultCache: f.cache });
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it("does not store failures or rejected business data, and still applies output budgets on hits", async () => {
    const f = fixture();
    f.execute.mockImplementationOnce(() => {
      throw new Error("private failure");
    });
    await f.executor.execute(f.call("failure"), { resultCache: f.cache });
    f.tool.resultCache!.shouldCache = () => false;
    await f.executor.execute(f.call("unusable"), { resultCache: f.cache });
    f.tool.resultCache!.shouldCache = () => true;
    f.execute.mockReturnValue({ location: "116.427,39.903", padding: "x".repeat(1000) });
    await f.executor.execute(
      f.call("truncated"),
      { resultCache: f.cache },
      { maxOutputChars: 256 },
    );
    await f.executor.execute(f.call("full"), { resultCache: f.cache });
    expect(f.execute).toHaveBeenCalledTimes(4);
    const hit = vi.fn();
    const small = await f.executor.execute(
      f.call("small-hit"),
      { resultCache: f.cache, onCacheHit: hit },
      { maxOutputChars: 256 },
    );
    expect(JSON.parse(small.content).error.code).toBe("TOOL_RESULT_TRUNCATED");
    expect(small.content.length).toBeLessThanOrEqual(256);
    expect(f.execute).toHaveBeenCalledTimes(4);
    expect(hit).toHaveBeenCalledOnce();
  });

  it("never fills the cache with an aborted call or its late result", async () => {
    const f = fixture();
    const controller = new AbortController();
    let resolve!: (value: { location: string; padding: string }) => void;
    const pending = new Promise<{ location: string; padding: string }>((done) => {
      resolve = done;
    });
    f.execute.mockImplementationOnce(() => pending);
    const result = f.executor.execute(f.call("cancelled"), {
      signal: controller.signal,
      resultCache: f.cache,
    });
    controller.abort();
    await expect(result).rejects.toThrow("cancelled");
    resolve({ location: "116.427,39.903", padding: "" });
    await Promise.resolve();
    expect(f.cache.get(f.tool, { address: "北京站", city: "北京市" })).toBeUndefined();
  });

  it("evicts old entries instead of growing with a long conversation", async () => {
    const f = fixture();
    for (let index = 0; index < 33; index++) {
      await f.executor.execute(
        f.call(`call-${index}`, { address: `place-${index}`, city: "北京市" }),
        { resultCache: f.cache },
      );
    }
    expect(f.cache.get(f.tool, { address: "place-0", city: "北京市" })).toBeUndefined();
    expect(f.cache.get(f.tool, { address: "place-32", city: "北京市" })).toBeDefined();
  });
});
