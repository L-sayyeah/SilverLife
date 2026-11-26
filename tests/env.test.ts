import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import { readMemoryDatabaseOptions } from "../src/memory/persistence/config.ts";

const directories: string[] = [];

async function fixture(contents?: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "silverlife-env-"));
  directories.push(directory);
  const file = path.join(directory, ".env");
  if (contents !== undefined) await writeFile(file, contents, "utf8");
  return { directory, file };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    const resolved = path.resolve(directory);
    if (
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !path.basename(resolved).startsWith("silverlife-env-")
    )
      throw new Error("Unexpected configuration temporary path");
    await rm(resolved, { recursive: true, force: true });
  }
});

describe("project .env configuration", () => {
  it("loads BOM, CRLF, quotes and comments without printing configuration values", async () => {
    const { file } = await fixture(
      '\uFEFFLLM_MODEL="fixture-model"\r\nLLM_API_KEY="fixture#private" # comment\r\nAGENT_TRACE=1\r\nEMPTY=\r\n',
    );
    const env: NodeJS.ProcessEnv = {};
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    loadProjectEnv(file, env);
    expect(env).toEqual({
      LLM_MODEL: "fixture-model",
      LLM_API_KEY: "fixture#private",
      AGENT_TRACE: "1",
      EMPTY: "",
    });
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps terminal overrides, including empty values that disable an optional service", async () => {
    const { file } = await fixture(
      "LLM_MODEL=file-model\nAMAP_MAPS_API_KEY=file-key\nUSDA_MCP_URL=https://example.test/mcp\n",
    );
    const env = { LLM_MODEL: "terminal-model", AMAP_MAPS_API_KEY: "" };
    loadProjectEnv(file, env);
    expect(env).toEqual({
      LLM_MODEL: "terminal-model",
      AMAP_MAPS_API_KEY: "",
      USDA_MCP_URL: "https://example.test/mcp",
    });
    await writeFile(file, "LLM_MODEL=new-file-model\n", "utf8");
    loadProjectEnv(file, env);
    expect(env.LLM_MODEL).toBe("terminal-model");
  });

  it("allows missing .env when configuration is provided by the terminal or CI", async () => {
    const { file } = await fixture();
    const env = { LLM_MODEL: "terminal-model" };
    expect(() => loadProjectEnv(file, env)).not.toThrow();
    expect(env).toEqual({ LLM_MODEL: "terminal-model" });
  });

  it("rejects an unreadable file with a fixed message and leaves configuration untouched", async () => {
    const { directory } = await fixture();
    const badPath = path.join(directory, "fixture-private-key");
    await mkdir(badPath);
    const env = { LLM_MODEL: "terminal-model" };
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    expect(() => loadProjectEnv(badPath, env)).toThrow(
      "项目 .env 加载失败，请检查文件路径和读取权限",
    );
    expect(env).toEqual({ LLM_MODEL: "terminal-model" });
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("anchors the default path to the project rather than the terminal working directory", () => {
    expect(PROJECT_ENV_PATH).toBe(path.resolve(import.meta.dirname, "..", ".env"));
  });

  it("loads quoted database passwords and retains a terminal database override", async () => {
    const { file } = await fixture(
      'DB_HOST=database.example.test\nDB_PORT=5433\nDB_NAME=file_db\nDB_USER=fixture\nDB_PASSWORD="  fixture@#:/% password  "\n',
    );
    const env: NodeJS.ProcessEnv = { DB_NAME: "terminal_db" };
    loadProjectEnv(file, env);
    expect(readMemoryDatabaseOptions(env)).toMatchObject({
      host: "database.example.test",
      port: 5433,
      database: "terminal_db",
      user: "fixture",
      password: "  fixture@#:/% password  ",
    });
  });
});
