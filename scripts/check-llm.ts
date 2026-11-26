import { loadProjectEnv } from "../src/config/env.ts";
import { OpenAICompatibleProvider } from "../src/llm/openai-compatible.ts";
import { LLMRequestError, llmFailureMessage } from "../src/llm/errors.ts";

loadProjectEnv();
try {
  const provider = new OpenAICompatibleProvider({
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "",
    baseUrl: process.env.LLM_BASE_URL ?? "https://api.openai.com/v1",
    timeoutMs: 20000,
  });
  await provider.generate([{ role: "user", content: "Reply with OK." }], []);
  console.log("[LLM] PASS: 当前模型连接与基础响应正常。");
} catch (error) {
  if (error instanceof LLMRequestError) {
    console.error(`[LLM] ${error.code}${error.status ? ` (HTTP ${error.status})` : ""}`);
    console.error(llmFailureMessage(error));
    if (["LLM_CONNECTION_TIMEOUT", "LLM_NETWORK_ERROR"].includes(error.code))
      console.error("[LLM] 请检查模型服务是否在线、LLM_BASE_URL，以及网络或代理连接。");
  } else console.error("[LLM] 检查未通过，请核对模型配置、网络或响应格式。");
  process.exitCode = 1;
}
