import { randomInt, randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import Type from "typebox";
import { loadProjectEnv } from "../src/config/env.ts";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.ts";
import { LLMRequestError, llmFailureMessage } from "../src/llm/errors.ts";

// Random order is never disclosed in the prompt: an HTTP 200 or an attachment
// acknowledgement alone cannot pass this actual visual-understanding check.
const palette = [
  { name: "red", rgb: [255, 0, 0] },
  { name: "green", rgb: [0, 200, 0] },
  { name: "blue", rgb: [0, 0, 255] },
  { name: "yellow", rgb: [255, 255, 0] },
  { name: "cyan", rgb: [0, 255, 255] },
  { name: "magenta", rgb: [255, 0, 255] },
];
for (let i = palette.length - 1; i > 0; i--) {
  const j = randomInt(i + 1);
  [palette[i], palette[j]] = [palette[j]!, palette[i]!];
}
function chunk(type: string, bytes: Buffer) {
  const kind = Buffer.from(type);
  const length = Buffer.alloc(4),
    checksum = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  checksum.writeUInt32BE(crc32(Buffer.concat([kind, bytes])));
  return Buffer.concat([length, kind, bytes, checksum]);
}
const width = 480,
  height = 100;
const header = Buffer.alloc(13);
header.writeUInt32BE(width, 0);
header.writeUInt32BE(height, 4);
header[8] = 8;
header[9] = 2;
const pixels = Buffer.alloc(height * (width * 3 + 1));
for (let y = 0; y < height; y++)
  for (let x = 0; x < width; x++)
    for (let c = 0; c < 3; c++)
      pixels[y * (width * 3 + 1) + 1 + x * 3 + c] = palette[Math.floor(x / 80)]!.rgb[c]!;
const png = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  chunk("IHDR", header),
  chunk("IDAT", deflateSync(pixels)),
  chunk("IEND", Buffer.alloc(0)),
]);

loadProjectEnv();
try {
  const model = process.env.LLM_MODEL ?? "";
  const baseUrl = process.env.LLM_BASE_URL ?? "https://api.openai.com/v1";
  const provider = new OpenAICompatibleProvider({
    model,
    baseUrl,
    apiKey: process.env.LLM_API_KEY ?? "",
    timeoutMs: 30000,
    ...(/\.aliyuncs\.com$/u.test(new URL(baseUrl).hostname) && /^qwen3\.[5-8]/u.test(model)
      ? { enableThinking: false }
      : {}),
  });
  const response = await provider.generate(
    [
      {
        role: "system",
        content:
          "Inspect the attached image and call reportSyntheticImage once. This is synthetic test data. Do not infer its contents from filenames. Do not return prose.",
      },
      {
        role: "user",
        content:
          "Identify the six vertical color blocks from left to right. Report colors using the provided enum. The correct order is only present in the image.",
        images: [{ id: randomUUID(), name: "synthetic.png", mimeType: "image/png" }],
      },
    ],
    [
      {
        name: "reportSyntheticImage",
        description:
          "Report the six colors seen in the synthetic image from left to right; no external operation is performed.",
        parameters: Type.Object(
          {
            colors: Type.Array(Type.Union(palette.map((p) => Type.Literal(p.name))), {
              minItems: 6,
              maxItems: 6,
            }),
          },
          { additionalProperties: false },
        ),
      },
    ],
    {
      maxOutputTokens: 1000,
      resolveImage: async () => `data:image/png;base64,${png.toString("base64")}`,
    },
  );
  if (
    response.type !== "tool_calls" ||
    response.calls.length !== 1 ||
    response.calls[0]!.name !== "reportSyntheticImage"
  )
    throw new Error("VISION_CHECK_UNEXPECTED_RESPONSE");
  const args: unknown = JSON.parse(response.calls[0]!.argumentsJson);
  if (
    !args ||
    typeof args !== "object" ||
    !("colors" in args) ||
    JSON.stringify(args.colors) !== JSON.stringify(palette.map((p) => p.name))
  )
    throw new Error("VISION_CHECK_CONTENT_MISMATCH");
  console.log(
    "[Vision] PASS: 当前主模型正确识别随机色块顺序，并返回有效工具调用。未连接MCP或数据库，未执行工具。",
  );
} catch (error) {
  if (error instanceof LLMRequestError) {
    console.error(`[Vision] ${error.code}${error.status ? ` (HTTP ${error.status})` : ""}`);
    console.error(llmFailureMessage(error));
  } else console.error("[Vision] FAIL: 未通过图片内容与工具调用验证，请核对模型能力和配置。");
  process.exitCode = 1;
}
