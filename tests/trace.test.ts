import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileTraceLogger, type FileTraceLogger } from "../src/observability/trace.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

let directory: string;
let loggers: FileTraceLogger[];
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "silverlife-trace-"));
  loggers = [];
});
afterEach(async () => {
  for (const logger of loggers) await logger.close();
  vi.restoreAllMocks();
  const resolved = path.resolve(directory);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith("silverlife-trace-")
  )
    throw new Error("Unexpected trace temporary path");
  await fs.rm(resolved, { recursive: true, force: true });
});

describe("file Trace logger", () => {
  it("reports failed close without throwing to callers and exposes incomplete I/O state", async () => {
    const onError = vi.fn();
    const logger = await createFileTraceLogger(path.join(directory, "close-error.jsonl"), {
      onError,
      openFile: async () => ({
        appendFile: async () => {},
        close: async () => {
          throw new Error("private storage detail");
        },
      }),
    });
    loggers.push(logger);
    logger.write({ type: "run_finished", status: "completed" });
    await expect(logger.close()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
    expect(logger.snapshot()).toMatchObject({ failed: true, writtenEvents: 1, pendingBytes: 0 });
  });
  it("creates directories, writes ordered UTF-8 JSONL snapshots and drains before closing", async () => {
    const filePath = path.join(directory, "nested", "trace.jsonl");
    const logger = await createFileTraceLogger(filePath);
    loggers.push(logger);
    const first = { type: "run_started", maxModelCalls: 0, label: "测试\n换行" };
    logger.write(first);
    first.maxModelCalls = 100;
    for (let count = 1; count <= 30; count++)
      logger.write({ type: "model_requested", modelCall: count });
    const closing = logger.close();
    expect(logger.close()).toBe(closing);
    await closing;
    logger.write({ type: "after_close" });
    const text = await fs.readFile(filePath, "utf8");
    expect(text.endsWith("\n")).toBe(true);
    const rows = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(31);
    expect(rows[0]).toMatchObject({ maxModelCalls: 0 });
    expect(rows[0]).not.toHaveProperty("label");
    expect(rows.map((row) => row.maxModelCalls ?? row.modelCall)).toEqual(
      Array.from({ length: 31 }, (_, index) => index),
    );
    expect(rows.map((row) => row.sequence)).toEqual(
      Array.from({ length: 31 }, (_, index) => index + 1),
    );
    expect(rows.every((row) => Number.isFinite(Date.parse(row.timestamp)))).toBe(true);
    expect(logger.filePath).toBe(path.resolve(filePath));
  });

  it("appends to an existing custom file", async () => {
    const filePath = path.join(directory, "custom.jsonl");
    await fs.writeFile(filePath, '{"type":"previous"}\n', "utf8");
    const logger = await createFileTraceLogger(filePath);
    loggers.push(logger);
    logger.write({ type: "run_started" });
    await logger.close();
    const rows = (await fs.readFile(filePath, "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.map((row) => row.type)).toEqual(["previous", "run_started"]);
  });

  it("reports a safe initialization error when the parent is a file", async () => {
    const blocked = path.join(directory, "private-parent");
    await fs.writeFile(blocked, "not a directory");
    await expect(createFileTraceLogger(path.join(blocked, "trace.jsonl"))).rejects.toThrow(
      /^Trace 日志初始化失败，请检查日志路径和写入权限$/u,
    );
  });

  it("isolates serialization errors from callers and continues logging valid events", async () => {
    const onError = vi.fn(() => {
      throw new Error("observer failure");
    });
    const logger = await createFileTraceLogger(path.join(directory, "serialization.jsonl"), {
      onError,
    });
    loggers.push(logger);
    const cyclic: { self?: object } = {};
    cyclic.self = cyclic;
    expect(() => logger.write(cyclic)).not.toThrow();
    expect(() => logger.write({ value: 1n })).not.toThrow();
    logger.write({ type: "model_requested", modelCall: 1 });
    await logger.close();
    expect(onError).toHaveBeenCalledOnce();
    expect(JSON.parse(await fs.readFile(logger.filePath, "utf8")).type).toBe("model_requested");
  });

  it("handles a failed file write without throwing or repeating error notifications", async () => {
    const filePath = path.join(directory, "write-error.jsonl");
    const file = await fs.open(filePath, "a");
    vi.mocked(fs.open).mockResolvedValueOnce(file);
    const onError = vi.fn();
    const logger = await createFileTraceLogger(filePath, { onError });
    loggers.push(logger);
    // 关闭真实句柄，确定性地模拟后续写入失败，不依赖系统权限或磁盘空间。
    await file.close();
    logger.write({ type: "run_started" });
    logger.write({ type: "run_finished", status: "completed" });
    await expect(logger.close()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
    expect(await fs.readFile(filePath, "utf8")).toBe("");
  });
});
