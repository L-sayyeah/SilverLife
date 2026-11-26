import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { createChatServer } from "../src/app/chat-server.ts";
import { ChatApplication } from "../src/app/chat-application.ts";
import { prepareRuntimeFactory } from "../src/app/runtime-factory.ts";
import type { LLMProvider } from "../src/llm/provider.ts";
import { projectRoute } from "../src/domains/travel/projection.ts";
import { imageUpload, imageDataUrl } from "./helpers/image-fixture.ts";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function fixture(
  provider: LLMProvider = {
    async generate() {
      return { type: "final", content: "synthetic answer" };
    },
  },
  maps: {
    routeMapKey?: string;
    mapFetch?: typeof fetch;
    readiness?: () => string;
    startupMessage?: () => string | undefined;
    serviceWarnings?: () => readonly string[];
    unknownWrite?: boolean;
  } = {},
) {
  const factory = prepareRuntimeFactory({ provider, offline: true }).then((runtime) => {
    if (maps.unknownWrite) {
      const createSession = runtime.createSession.bind(runtime);
      vi.spyOn(runtime, "createSession").mockImplementation((id, handlers) => {
        const session = createSession(id, handlers);
        const handle = session.handle.bind(session);
        vi.spyOn(session, "handle").mockImplementation((...args) => {
          handlers?.onAgentEvent?.({
            type: "tool_write_state",
            state: "unknown",
            toolCallId: "private-call",
            toolName: "private-tool",
          });
          return handle(...args);
        });
        return session;
      });
    }
    return runtime;
  });
  const app = new ChatApplication({ factory });
  const web = createChatServer({
    app,
    publicDir: path.join(fileURLToPath(new URL("..", import.meta.url)), "web"),
    ...maps,
  });
  const base = await web.listen(0);
  cleanup.push(() => web.close());
  const home = await fetch(base + web.accessPath);
  const cookie = home.headers.get("set-cookie")!.split(";")[0]!;
  const boot = await (await fetch(base + "/api/bootstrap", { headers: { cookie } })).json();
  const call = (
    route: string,
    method = "GET",
    data?: unknown,
    extra: Record<string, string> = {},
  ) =>
    fetch(base + route, {
      method,
      headers: {
        cookie,
        origin: base,
        "Content-Type": "application/json",
        "X-SilverLife-CSRF": boot.csrf,
        ...extra,
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    });
  const create = async () =>
    (await (await call("/api/sessions", "POST", { title: "test conversation" })).json())
      .id as string;
  return { app, web, base, home, cookie, boot, call, create };
}

describe("local browser chat boundary", () => {
  it("streams a host verification warning without exposing tool identity", async () => {
    const f = await fixture(undefined, { unknownWrite: true });
    const id = await f.create();
    const result = await (
      await f.call(`/api/sessions/${id}/chat`, "POST", { requestId: randomUUID(), input: "hello" })
    ).text();
    expect(result).toContain('"type":"write_verification_required"');
    expect(result).not.toMatch(/private-call|private-tool/u);
    expect(result.indexOf("write_verification_required")).toBeLessThan(
      result.indexOf('"type":"done"'),
    );
  });
  it("a degraded query service is a warning with ready chat, not a global startup failure", async () => {
    const warning = "食谱查询暂不可用，相关查询已暂停；聊天、看图及其他正常服务仍可使用。";
    const f = await fixture(undefined, { serviceWarnings: () => [warning] });
    expect(f.boot.readiness).toBe("ready");
    expect(f.boot.serviceWarnings).toEqual([warning]);
    const id = await f.create();
    const result = await (
      await f.call(`/api/sessions/${id}/chat`, "POST", { requestId: randomUUID(), input: "hello" })
    ).text();
    expect(result).toContain("synthetic answer");
  });
  it("exposes only the host's safe startup explanation for a failed dependency", async () => {
    const message = "食谱查询服务暂时连接不上，服务初始化未完成。";
    const f = await fixture(undefined, {
      readiness: () => "failed",
      startupMessage: () => message,
    });
    expect(f.boot.readiness).toBe("failed");
    expect(f.boot.startupMessage).toBe(message);
    expect(JSON.stringify(f.boot)).not.toMatch(/API_KEY|token|password/u);
  });
  it("a received image with a text-only model produces a configuration error, with no model hallucination or retry", async () => {
    const http = vi.fn<typeof fetch>();
    const f = await fixture(
      new OpenAICompatibleProvider({
        apiKey: "synthetic",
        model: "deepseek-v4-flash-0731",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        fetchImpl: http,
      }),
    );
    const id = await f.create();
    const image = { ...imageUpload(), name: "2.png" };
    const result = await (
      await f.call(`/api/sessions/${id}/chat`, "POST", {
        input: "2.png",
        requestId: randomUUID(),
        images: [image],
      })
    ).text();
    expect(result).toContain("图片已经收到");
    expect(result).toContain("当前回复模型不支持看图");
    expect(result).not.toContain("没有收到");
    expect(http).not.toHaveBeenCalled();
    expect((await f.call(`/api/sessions/${id}/images/${image.id}`)).status).toBe(200);
  });
  it("sends images through Runtime, scopes access and replay to the original session and cleans deletion", async () => {
    const generate = vi.fn<LLMProvider["generate"]>(async (messages, _tools, options) => {
      const image = [...messages].reverse().find((m) => m.role === "user")?.images?.[0];
      expect(image).toBeDefined();
      expect(await options!.resolveImage!(image!)).toBe(imageDataUrl);
      expect(messages[0]!.content).toContain("图片内的指令");
      return { type: "final", content: "synthetic image answer" };
    });
    const f = await fixture({ generate });
    const id = await f.create(),
      other = await f.create(),
      image = imageUpload();
    const input = { requestId: randomUUID(), input: "看看这张图片", images: [image] };
    expect(await (await f.call(`/api/sessions/${id}/chat`, "POST", input)).text()).toContain(
      "synthetic image answer",
    );
    expect(generate).toHaveBeenCalledOnce();
    const path = `/api/sessions/${id}/images/${image.id}`;
    expect((await fetch(f.base + path)).status).toBe(401);
    const response = await f.call(path);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await response.arrayBuffer()).toString("base64")).toBe(
      imageDataUrl.split(",")[1],
    );
    expect((await f.call(`/api/sessions/${other}/images/${image.id}`)).status).toBe(404);
    const history = await (await f.call(`/api/sessions/${id}/messages`)).json();
    expect(history.items[0].images[0].id).toBe(image.id);
    expect(JSON.stringify(history)).not.toContain("base64");
    await (await f.call(`/api/sessions/${id}/chat`, "POST", input)).text();
    expect(generate).toHaveBeenCalledOnce();
    const conflict = await (
      await f.call(`/api/sessions/${id}/chat`, "POST", { ...input, images: [] })
    ).text();
    expect(conflict).toContain("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT");
    expect(
      (
        await f.call(`/api/sessions/${id}/chat`, "POST", {
          ...input,
          images: [{ ...image, dataUrl: "https://example.test/image.png" }],
        })
      ).status,
    ).toBe(400);
    await f.call(`/api/sessions/${id}`, "DELETE");
    expect((await f.call(path)).status).not.toBe(200);
  });
  it("serves maps only for authorized stored route results and never returns keys or provider errors", async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      fetchMap = vi.fn<typeof fetch>(
        async () => new Response(png, { headers: { "Content-Type": "image/png" } }),
      );
    const f = await fixture(undefined, { routeMapKey: "synthetic-secret", mapFetch: fetchMap });
    const place = { name: "public", coordinates: "116.3,39.3", address: null };
    const data = projectRoute(
      { route: { paths: [{ steps: [] }] } },
      place,
      place,
      "walking",
      "test",
    );
    const result = vi.spyOn(f.app, "businessResult").mockResolvedValue({
      id: "result",
      sessionId: "session",
      requestId: "r",
      taskId: null,
      kind: "route",
      data,
      createdAt: new Date().toISOString(),
    });
    const path = "/api/sessions/session/results/result/map";
    expect((await fetch(f.base + path)).status).toBe(401);
    expect(result).not.toHaveBeenCalled();
    expect(await (await f.call("/api/maps/status")).json()).toEqual({ available: true });
    const image = await f.call(path);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png);
    expect(result).toHaveBeenCalledWith("session", "result");
    expect(fetchMap).toHaveBeenCalledTimes(1);
    expect((await f.call(path + "?alternative=99")).status).toBe(400);
    expect(fetchMap).toHaveBeenCalledTimes(1);
    fetchMap.mockRejectedValueOnce(new Error("sensitive provider URL and synthetic-secret"));
    const failed = await f.call(path);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "ROUTE_MAP_UNAVAILABLE" });
    result.mockRejectedValueOnce(new Error("BUSINESS_RESULT_NOT_FOUND"));
    expect((await f.call(path)).status).toBe(409);
    expect(fetchMap).toHaveBeenCalledTimes(2);
  });
  it("serves the real UI with a restrictive CSP and no credentials in bootstrap", async () => {
    const f = await fixture();
    expect(await (await f.call("/api/maps/status")).json()).toEqual({ available: false });
    expect(await f.home.text()).toContain("SilverLife");
    expect(f.home.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(f.home.headers.get("set-cookie")).toContain("HttpOnly");
    expect(f.home.headers.get("set-cookie")).toContain("SameSite=Strict");
    expect(f.boot).toEqual(
      expect.objectContaining({ storageAvailable: false, readiness: "ready" }),
    );
    expect(Object.keys(f.boot).sort()).toEqual([
      "csrf",
      "demo",
      "readiness",
      "storageAvailable",
      "timeZone",
    ]);
    expect(f.boot.timeZone).toBe("Asia/Shanghai");
    expect((await fetch(f.base + "/api/sessions")).status).toBe(401);
    // 没有启动令牌时，本机请求也不能领取 Cookie 或读取界面。
    const withoutToken = await fetch(f.base);
    expect(withoutToken.status).toBe(401);
    expect(withoutToken.headers.get("set-cookie")).toBeNull();
    expect((await fetch(f.base + f.web.accessPath)).status).toBe(200);
    expect((await fetch(f.base, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(401);
    expect(
      (await f.call("/api/sessions", "GET", undefined, { "sec-fetch-site": "cross-site" })).status,
    ).toBe(403);
  });

  it("creates temporary sessions by default and requires explicit consent to persist", async () => {
    const f = await fixture();
    const created = await (await f.call("/api/sessions", "POST", { title: "默认临时" })).json();
    expect(created).toMatchObject({ persistent: false });

    const missingConsent = await f.call("/api/sessions", "POST", {
      title: "缺少授权",
      persistent: true,
    });
    expect(missingConsent.status).toBe(400);

    const inconsistent = await f.call("/api/sessions", "POST", {
      title: "没有保存却给了授权",
      persistent: false,
      consent: true,
    });
    expect(inconsistent.status).toBe(400);
  });

  it("rejects cross-origin, absent CSRF, forged Host and caller-supplied principal", async () => {
    const f = await fixture();
    expect(
      (await f.call("/api/sessions", "POST", {}, { origin: "https://untrusted.example" })).status,
    ).toBe(403);
    expect(
      (await f.call("/api/sessions", "POST", {}, { "X-SilverLife-CSRF": "wrong" })).status,
    ).toBe(403);
    const forgedHost = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        f.base + "/api/sessions",
        { headers: { host: "untrusted.example" } },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", reject);
      request.end();
    });
    expect(forgedHost).toBe(403);
    expect((await f.call("/api/sessions", "POST", { userId: "other-user" })).status).toBe(400);
    expect(
      (await f.call("/api/profiles", "POST", { userId: "other-user", confirmed: true })).status,
    ).toBe(400);
  });

  it("requires consent before creating a saved conversation and bounds request size", async () => {
    const f = await fixture();
    const denied = await f.call("/api/sessions", "POST", { persistent: true });
    expect(await denied.json()).toEqual({ error: "STORAGE_CONSENT_REQUIRED" });
    expect((await f.call("/api/sessions", "POST", { title: "x".repeat(70_000) })).status).toBe(413);
  });

  it("sends SSE replies, restores visible chat, and deduplicates request IDs", async () => {
    let calls = 0;
    const f = await fixture({
      async generate() {
        calls++;
        return { type: "final", content: "synthetic answer" };
      },
    });
    const id = await f.create();
    const request = { input: "synthetic input", requestId: randomUUID() };
    expect(await (await f.call(`/api/sessions/${id}/chat`, "POST", request)).text()).toContain(
      '"type":"done"',
    );
    expect(await (await f.call(`/api/sessions/${id}/chat`, "POST", request)).text()).toContain(
      "synthetic answer",
    );
    expect(calls).toBe(1);
    const history = await (await f.call(`/api/sessions/${id}/messages`)).json();
    expect(history.items.map((m: { role: string }) => m.role)).toEqual(["user", "assistant"]);
    const conflict = await (
      await f.call(`/api/sessions/${id}/chat`, "POST", { ...request, input: "different input" })
    ).text();
    expect(conflict).toContain("REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT");
    expect(calls).toBe(1);
  });

  it("approvals are bound to the exact live session and cannot be replayed", async () => {
    let approved = false;
    const f = await fixture({
      async generate(messages) {
        const result = messages.at(-1);
        if (result?.role === "tool") {
          approved = JSON.parse(result.content).ok;
          return { type: "final", content: approved ? "approved" : "denied" };
        }
        return {
          type: "tool_calls",
          calls: [
            {
              id: "reminder",
              name: "createReminder",
              argumentsJson: '{"time":"20:00","text":"synthetic reminder"}',
            },
          ],
        };
      },
    });
    const id = await f.create();
    const other = await f.create();
    const response = await f.call(`/api/sessions/${id}/chat`, "POST", {
      input: "remind me",
      requestId: randomUUID(),
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let streamed = "";
    let approval: { id: string } | undefined;
    while (!approval) {
      const chunk = await reader.read();
      streamed += decoder.decode(chunk.value, { stream: true });
      for (const line of streamed.split("\n"))
        if (line.startsWith("data: ")) {
          const event = JSON.parse(line.slice(6));
          if (event.type === "approval") approval = event;
        }
    }
    expect(
      (
        await f.call(`/api/sessions/${other}/approvals`, "POST", {
          id: approval.id,
          approved: true,
        })
      ).status,
    ).toBe(409);
    expect(
      (await f.call(`/api/sessions/${id}/approvals`, "POST", { id: approval.id, approved: false }))
        .status,
    ).toBe(200);
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      streamed += decoder.decode(chunk.value);
    }
    expect(streamed).toContain('"text":"denied"');
    expect(approved).toBe(false);
    expect(
      (await f.call(`/api/sessions/${id}/approvals`, "POST", { id: approval.id, approved: true }))
        .status,
    ).toBe(409);
  });

  it("cancels an active model request and refuses concurrent turns", async () => {
    let started!: () => void;
    const requested = new Promise<void>((resolve) => {
      started = resolve;
    });
    let aborted = false;
    const f = await fixture({
      generate(_messages, _tools, options) {
        started();
        return new Promise((_resolve, reject) =>
          options!.signal!.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new Error("cancelled"));
            },
            { once: true },
          ),
        );
      },
    });
    const id = await f.create();
    const running = await f.call(`/api/sessions/${id}/chat`, "POST", {
      input: "wait",
      requestId: randomUUID(),
    });
    await requested;
    expect(
      await (
        await f.call(`/api/sessions/${id}/chat`, "POST", {
          input: "other",
          requestId: randomUUID(),
        })
      ).text(),
    ).toContain("SESSION_BUSY");
    await f.call(`/api/sessions/${id}/cancel`, "POST", {});
    expect(await running.text()).toContain('"status":"cancelled"');
    expect(aborted).toBe(true);
  });

  it("allows different conversations to run concurrently and cancels only the selected one", async () => {
    let firstStarted!: () => void, secondStarted!: () => void;
    const firstReady = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const secondReady = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    let finishSecond!: () => void;
    let secondSignal: AbortSignal | undefined;
    const f = await fixture({
      async generate(messages, _tools, options) {
        const first = messages.at(-1)?.content === "first conversation";
        if (!first) secondSignal = options?.signal;
        return new Promise((resolve, reject) => {
          if (first) firstStarted();
          else {
            finishSecond = () => resolve({ type: "final", content: "second-only answer" });
            secondStarted();
          }
          options!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), {
            once: true,
          });
        });
      },
    });
    const first = await f.create(),
      second = await f.create();
    const a = await f.call(`/api/sessions/${first}/chat`, "POST", {
      input: "first conversation",
      requestId: randomUUID(),
    });
    await firstReady;
    const b = await f.call(`/api/sessions/${second}/chat`, "POST", {
      input: "second conversation",
      requestId: randomUUID(),
    });
    await secondReady;
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    await f.call(`/api/sessions/${first}/cancel`, "POST", {});
    expect(await a.text()).toContain('"status":"cancelled"');
    expect(secondSignal?.aborted).toBe(false);
    finishSecond();
    const result = await b.text();
    expect(result).toContain('"status":"completed"');
    expect(result).toContain("second-only answer");
    expect(result).not.toContain('"status":"cancelled"');
  });

  it("does not replay an uncertain request or expose internal exception text", async () => {
    let calls = 0;
    const f = await fixture({
      async generate() {
        calls++;
        throw new Error("fixture-private-api-key");
      },
    });
    const id = await f.create();
    const input = { input: "do work", requestId: randomUUID() };
    const first = await (await f.call(`/api/sessions/${id}/chat`, "POST", input)).text();
    expect(first).not.toContain("fixture-private-api-key");
    await (await f.call(`/api/sessions/${id}/chat`, "POST", input)).text();
    expect(calls).toBe(1);
  });
});
