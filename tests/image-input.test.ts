import { describe, expect, it, vi } from "vitest";
import { decodeImageUploads } from "../src/memory/image-input.ts";
import { IMAGE_LIMITS } from "../src/agent/images.ts";
import type { AgentMessage } from "../src/agent/types.ts";
import { assertAgentMessages } from "../src/agent/messages.ts";
import { ContextBuilder, estimateContextTokens } from "../src/agent/context.ts";
import { prepareAgentContext } from "../src/memory/context/types.ts";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.ts";
import { imageDataUrl, imageUpload } from "./helpers/image-fixture.ts";

describe("image input boundaries and model context", () => {
  it("rejects the documented Alibaba text-only snapshot before reading bytes or making HTTP calls", async () => {
    const http = vi.fn<typeof fetch>(async () =>
      Response.json({ choices: [{ finish_reason: "stop", message: { content: "synthetic" } }] }),
    );
    const image = decodeImageUploads([imageUpload()])[0]!.image;
    const resolver = vi.fn(async () => imageDataUrl);
    const provider = new OpenAICompatibleProvider({
      apiKey: "synthetic",
      model: "deepseek-v4-flash-0731",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      fetchImpl: http,
    });
    await expect(
      provider.generate([{ role: "user", content: "2.png", images: [image] }], [], {
        resolveImage: resolver,
      }),
    ).rejects.toMatchObject({ code: "LLM_IMAGE_INPUT_UNSUPPORTED" });
    expect(http).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    await provider.generate([{ role: "user", content: "hello" }], []);
    expect(http).toHaveBeenCalledOnce();
    const otherVendor = new OpenAICompatibleProvider({
      apiKey: "synthetic",
      model: "deepseek-v4-flash-0731",
      baseUrl: "https://example.test/v1",
      fetchImpl: http,
    });
    await otherVendor.generate([{ role: "user", content: "photo", images: [image] }], [], {
      resolveImage: resolver,
    });
    expect(http).toHaveBeenCalledTimes(2);
  });
  it("validates raster bytes, MIME, dimensions, count, size and duplicate IDs", () => {
    const upload = imageUpload();
    const [decoded] = decodeImageUploads([upload]);
    expect(decoded!.image).toEqual({ id: upload.id, name: upload.name, mimeType: "image/png" });
    expect(decoded!.data.toString("base64")).toBe(upload.dataUrl.split(",")[1]);
    expect(() => decodeImageUploads([upload, upload])).toThrow("INVALID_IMAGE");
    expect(() => decodeImageUploads(Array.from({ length: 4 }, imageUpload))).toThrow(
      "TOO_MANY_IMAGES",
    );
    for (const dataUrl of [
      "https://example.test/photo.png",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:image/png;base64,SGVsbG8=",
      imageDataUrl.replace("image/png", "image/jpeg"),
    ]) {
      expect(() => decodeImageUploads([{ ...upload, dataUrl }])).toThrow("INVALID_IMAGE");
    }
    const giant = Buffer.from(decoded!.data);
    giant.writeUInt32BE(9000, 16);
    expect(() =>
      decodeImageUploads([
        { ...upload, dataUrl: "data:image/png;base64," + giant.toString("base64") },
      ]),
    ).toThrow("IMAGE_TOO_LARGE");
    expect(() => decodeImageUploads([{ ...upload, dataUrl: "x".repeat(3_000_000) }])).toThrow(
      "IMAGE_TOO_LARGE",
    );
    expect(() => decodeImageUploads([{ ...upload, name: "../secret.png" }])).toThrow(
      "INVALID_IMAGE",
    );
  });

  it("serializes actual image bytes as OpenAI content parts and fails closed if unavailable", async () => {
    const image = decodeImageUploads([imageUpload()])[0]!.image;
    const http = vi.fn<typeof fetch>(async () =>
      Response.json({
        choices: [{ finish_reason: "stop", message: { content: "synthetic vision answer" } }],
      }),
    );
    const provider = new OpenAICompatibleProvider({
      apiKey: "synthetic",
      baseUrl: "https://example.test/v1",
      model: "synthetic-vision",
      fetchImpl: http,
    });
    const messages: AgentMessage[] = [
      { role: "system", content: "trusted" },
      { role: "user", content: "描述图片", images: [image] },
    ];
    await expect(provider.generate(messages, [])).rejects.toThrow("IMAGE_CONTENT_UNAVAILABLE");
    expect(http).not.toHaveBeenCalled();
    const resolver = vi.fn(async () => imageDataUrl);
    await provider.generate(messages, [], { resolveImage: resolver });
    const body = JSON.parse(String(http.mock.calls[0]![1]!.body));
    expect(body.messages[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "描述图片" },
        { type: "image_url", image_url: { url: imageDataUrl } },
      ],
    });
    expect(messages[1]).toHaveProperty("images", [image]);
    await expect(
      provider.generate(messages, [], { resolveImage: resolver, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(http).toHaveBeenCalledOnce();
  });

  it("budgets images separately, retains newest images, and persists references without Base64", () => {
    const images = Array.from({ length: 9 }, () => decodeImageUploads([imageUpload()])[0]!.image);
    const messages: AgentMessage[] = [{ role: "system", content: "trusted" }];
    for (let i = 0; i < 3; i++)
      messages.push(
        { role: "user", content: "image question", images: images.slice(i * 3, i * 3 + 3) },
        { role: "assistant", content: "answer" },
      );
    const context = new ContextBuilder({ maxEstimatedInputTokens: 80_000 }).build(messages, []);
    expect(context.messages.flatMap((m) => (m.role === "user" ? (m.images ?? []) : []))).toEqual(
      images.slice(3),
    );
    expect(context.messages[1]!.content).toContain("本轮图片预算未包含原图");
    expect(
      estimateContextTokens([{ role: "user", content: "x", images: [images[0]!] }], []),
    ).toBeGreaterThan(IMAGE_LIMITS.estimatedTokens);
    const saved = prepareAgentContext(
      messages,
      { summary: null, compactedTurnCount: 0 },
      "image question",
      "answer",
    );
    expect(saved.messages[0]).toHaveProperty("images", images.slice(0, 3));
    expect(JSON.stringify(saved)).not.toContain("base64");
    expect(() =>
      assertAgentMessages([{ role: "system", content: "x", images: [images[0]] }]),
    ).toThrow();
    expect(() =>
      assertAgentMessages([
        { role: "user", content: "x", images: [{ ...images[0], url: "https://example.test/" }] },
      ]),
    ).toThrow();
  });
});
