import { HttpEmbeddingProvider } from "../src/tools/discovery/embedding-provider.ts";
import { loadProjectEnv } from "../src/config/env.ts";

async function main(): Promise<void> {
  loadProjectEnv();
  const endpoint = process.env.EMBEDDING_ENDPOINT;
  const apiKey = process.env.EMBEDDING_API_KEY;
  const model = process.env.EMBEDDING_MODEL;

  if (!endpoint || !apiKey || !model) {
    throw new Error("请先设置 EMBEDDING_ENDPOINT、EMBEDDING_API_KEY、EMBEDDING_MODEL");
  }

  const embeddings = new HttpEmbeddingProvider({
    endpoint,
    apiKey,
    model,
    timeoutMs: 30_000,
  });

  const vectors = await embeddings.embed(["查询北京市的天气", "根据现有食材推荐菜谱"]);

  console.log("向量数量：", vectors.length);
  console.log(
    "各向量维度：",
    vectors.map((vector) => vector.length),
  );
}

main().catch(() => {
  console.error("Embedding 验证失败，请检查配置、模型权限和网络");
  process.exitCode = 1;
});
