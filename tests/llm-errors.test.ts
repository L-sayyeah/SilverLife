import { describe, it, expect, vi } from "vitest";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.ts";
import { LLMRequestError, llmFailureMessage } from "../src/llm/errors.ts";
import { AgentRuntime } from "../src/agent/runtime.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { SilverLifeSession, type SessionTraceEvent } from "../src/app/session.ts";
import { WorkflowRegistry } from "../src/workflow/registry.ts";
import { WorkflowHandoff } from "../src/workflow/handoff.ts";
import type { AgentTraceEvent } from "../src/agent/trace.ts";
import { traceMetadata } from "../src/observability/metadata.ts";

const provider = (http: typeof fetch, timeoutMs = 60000) =>
  new OpenAICompatibleProvider({
    apiKey: "test-only",
    model: "synthetic",
    baseUrl: "https://example.test/v1",
    fetchImpl: http,
    timeoutMs,
  });
describe("LLM service failures expose safe actionable causes", () => {
  it.each([
    [
      403,
      { error: { code: "AllocationQuota.FreeTierOnly", message: "PRIVATE-REMOTE-BODY" } },
      "LLM_FREE_QUOTA_EXHAUSTED",
    ],
    [403, { error: { type: "AllocationQuota.FreeTierOnly" } }, "LLM_FREE_QUOTA_EXHAUSTED"],
    [401, { error: { message: "PRIVATE-REMOTE-BODY" } }, "LLM_AUTHENTICATION_FAILED"],
    [
      403,
      { error: { message: "AllocationQuota.FreeTierOnly PRIVATE-REMOTE-BODY" } },
      "LLM_ACCESS_DENIED",
    ],
    [429, {}, "LLM_RATE_LIMITED"],
    [503, {}, "LLM_SERVICE_UNAVAILABLE"],
    [404, { error: { message: "PRIVATE-REMOTE-BODY" } }, "LLM_MODEL_OR_ENDPOINT_NOT_FOUND"],
    [400, {}, "LLM_REQUEST_REJECTED"],
  ])("maps HTTP %s without leaking remote text", async (status, body, code) => {
    const p = provider(async () => new Response(JSON.stringify(body), { status }));
    let failure: unknown;
    try {
      await p.generate([{ role: "user", content: "test" }], []);
    } catch (e) {
      failure = e;
    }
    expect(failure).toBeInstanceOf(LLMRequestError);
    expect(failure).toMatchObject({ code, status });
    expect(String(failure)).toContain(`HTTP ${status}`);
    expect(
      String(failure) + JSON.stringify(failure) + llmFailureMessage(failure as LLMRequestError),
    ).not.toContain("PRIVATE-REMOTE-BODY");
  });
  it.each([
    "invalid-json",
    JSON.stringify({ error: { code: "AllocationQuota.FreeTierOnly" }, padding: "x".repeat(17000) }),
  ])("bounds and rejects malformed or oversized error bodies", async (body) => {
    await expect(
      provider(async () => new Response(body, { status: 403 })).generate([], []),
    ).rejects.toMatchObject({ code: "LLM_ACCESS_DENIED" });
  });
  it("sanitizes network exceptions without retaining URLs or credentials", async () => {
    await expect(
      provider(async () => {
        throw new Error("PRIVATE-REMOTE-BODY");
      }).generate([], []),
    ).rejects.toMatchObject({
      code: "LLM_NETWORK_ERROR",
      message: "LLM API request failed: network error",
    });
  });
  it("distinguishes a connection timeout and retains only a fixed safe code", async () => {
    const p = provider(async () => {
      throw new TypeError("PRIVATE-REMOTE-BODY", {
        cause: Object.assign(new Error("PRIVATE-ADDRESS"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
      });
    });
    await expect(p.generate([], [])).rejects.toMatchObject({ code: "LLM_CONNECTION_TIMEOUT" });
  });
  it.each([
    ["<html>PRIVATE-REMOTE-BODY</html>", "LLM_INVALID_RESPONSE"],
    [JSON.stringify({ private: "PRIVATE-REMOTE-BODY" }), "LLM_INVALID_RESPONSE"],
    [JSON.stringify({ choices: [{ message: { content: "" } }] }), "LLM_INVALID_RESPONSE"],
    [
      JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "partial" } }] }),
      "LLM_RESPONSE_TRUNCATED",
    ],
  ])(
    "classifies invalid or incomplete successful HTTP responses without leaking text",
    async (body, code) => {
      const http = vi.fn<typeof fetch>(async () => new Response(body));
      const events: SessionTraceEvent[] = [];
      const session = new SilverLifeSession(
        new AgentRuntime(provider(http), new ToolRegistry()),
        new WorkflowRegistry(),
        new WorkflowHandoff(),
        { id: "llm-response-fault", onEvent: (e) => events.push(e) },
      );
      const reply = await session.handle("我最开始说要去哪里来着");
      expect(reply.status).toBe("failed");
      expect(reply.text).not.toMatch(/确认卡|保存|修改|PRIVATE/u);
      expect(events.find((e) => e.type === "session_error")).toMatchObject({ errorCode: code });
      expect(JSON.stringify(events)).not.toContain("PRIVATE");
      expect(http).toHaveBeenCalledOnce();
    },
  );
  it("treats a broken response body as a network failure, then allows the next turn to succeed", async () => {
    const http = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("PRIVATE-REMOTE-BODY"));
              },
            }),
          ),
      )
      .mockImplementationOnce(async () =>
        Response.json({ choices: [{ message: { content: "您好。" } }] }),
      );
    const session = new SilverLifeSession(
      new AgentRuntime(provider(http), new ToolRegistry()),
      new WorkflowRegistry(),
      new WorkflowHandoff(),
    );
    const first = await session.handle("我最开始说要去哪里来着");
    expect(first.status).toBe("failed");
    expect(first.text).toBe(llmFailureMessage(new LLMRequestError(0)));
    expect(http).toHaveBeenCalledOnce();
    const next = await session.handle("你好");
    expect(next.status).toBe("completed");
    expect(next.text).toBe("您好。");
    expect(http).toHaveBeenCalledTimes(2);
  });
  it("reports the Provider's deadline without retaining an abort error or retrying", async () => {
    const http = vi.fn<typeof fetch>(
      async (_url, options) =>
        new Promise((_resolve, reject) => {
          options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), {
            once: true,
          });
        }),
    );
    await expect(provider(http, 15).generate([], [])).rejects.toMatchObject({
      code: "LLM_TIMEOUT",
    });
    expect(http).toHaveBeenCalledOnce();
  });
  it("reports a Runtime model deadline as a reply timeout instead of an unconfirmed operation", async () => {
    const generate = vi.fn(async () => new Promise<never>(() => {}));
    const session = new SilverLifeSession(
      new AgentRuntime({ generate }, new ToolRegistry(), { modelTimeoutMs: 15 }),
      new WorkflowRegistry(),
      new WorkflowHandoff(),
    );
    const reply = await session.handle("你好");
    expect(reply.status).toBe("failed");
    expect(reply.text).toContain("超时");
    expect(reply.text).not.toContain("确认卡");
    expect(generate).toHaveBeenCalledOnce();
  });
  it("preserves user cancellation instead of misreporting a service fault", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const p = provider(async () => {
      controller.abort(reason);
      throw reason;
    });
    await expect(p.generate([], [], { signal: controller.signal })).rejects.toBe(reason);
  });
  it("keeps missing-model diagnostics in the existing trace metadata whitelist", () => {
    const error = new LLMRequestError(404);
    expect(llmFailureMessage(error)).toContain("配置");
    expect(llmFailureMessage(error)).not.toContain("稍后再试");
    expect(
      traceMetadata({ type: "run_failed", errorCode: error.code, message: "PRIVATE" }, []),
    ).toEqual({
      type: "run_failed",
      errorCode: "LLM_MODEL_OR_ENDPOINT_NOT_FOUND",
    });
  });
  it("session surfaces fixed quota explanation and metadata, with no generic unconfirmed-write message", async () => {
    const trace: AgentTraceEvent[] = [],
      events: SessionTraceEvent[] = [];
    const runtime = new AgentRuntime(
      provider(
        async () =>
          new Response(
            JSON.stringify({
              error: { code: "AllocationQuota.FreeTierOnly", message: "PRIVATE-REMOTE-BODY" },
            }),
            { status: 403 },
          ),
      ),
      new ToolRegistry(),
      { onEvent: (e) => trace.push(e) },
    );
    const session = new SilverLifeSession(runtime, new WorkflowRegistry(), new WorkflowHandoff(), {
      id: "llm-quota-test",
      onEvent: (e) => events.push(e),
    });
    const result = await session.handle("hello");
    expect(result.status).toBe("failed");
    expect(result.text).toContain("免费额度");
    expect(result.text).not.toContain("提交尚未确认");
    expect(trace.find((e) => e.type === "run_failed")).toMatchObject({
      stage: "model",
      errorCode: "LLM_FREE_QUOTA_EXHAUSTED",
    });
    expect(events.find((e) => e.type === "session_error")).toMatchObject({
      errorCode: "LLM_FREE_QUOTA_EXHAUSTED",
    });
    expect(JSON.stringify({ trace, events })).not.toContain("PRIVATE-REMOTE-BODY");
    expect(
      traceMetadata(
        {
          type: "run_failed",
          errorCode: "LLM_FREE_QUOTA_EXHAUSTED",
          message: "PRIVATE-REMOTE-BODY",
        },
        [],
      ),
    ).toEqual({ type: "run_failed", errorCode: "LLM_FREE_QUOTA_EXHAUSTED" });
  });
});
