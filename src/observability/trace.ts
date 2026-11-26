import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { traceMetadata, traceSecrets } from "./metadata.ts";

export interface TraceFile {
  appendFile(data: string, encoding: "utf8"): Promise<unknown>;
  close(): Promise<void>;
}

export interface TraceSnapshot {
  writtenEvents: number;
  droppedEvents: number;
  pendingBytes: number;
  failed: boolean;
}

export interface FileTraceLogger {
  readonly filePath: string;
  write(event: object): void;
  close(): Promise<void>;
  snapshot(): TraceSnapshot;
}

/** 只持久化调用方提供的 Trace 元数据；按事件顺序异步写入，不等待业务链路。 */
export async function createFileTraceLogger(
  filePath: string,
  options: {
    onError?: () => void;
    maxEventBytes?: number;
    maxPendingBytes?: number;
    secrets?: readonly string[];
    /** 可信测试注入 I/O 故障；模型和工具参数不能选择此依赖。 */
    openFile?: (path: string) => Promise<TraceFile>;
  } = {},
): Promise<FileTraceLogger> {
  const maxEventBytes = options.maxEventBytes ?? 16_384;
  const maxPendingBytes = options.maxPendingBytes ?? 1_048_576;
  if (
    !Number.isSafeInteger(maxEventBytes) ||
    maxEventBytes < 256 ||
    maxEventBytes > 1_048_576 ||
    !Number.isSafeInteger(maxPendingBytes) ||
    maxPendingBytes < maxEventBytes ||
    maxPendingBytes > 16_777_216
  )
    throw new Error("Invalid Trace byte limits");
  const secrets = [...(options.secrets ?? traceSecrets())];
  const loggerId = randomUUID();
  const resolved = path.resolve(filePath);
  const file = await (async () => {
    try {
      await mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
      return await (options.openFile?.(resolved) ?? open(resolved, "a", 0o600));
    } catch {
      throw new Error("Trace 日志初始化失败，请检查日志路径和写入权限");
    }
  })();

  let pending = Promise.resolve();
  let closing: Promise<void> | undefined;
  let closed = false;
  let failed = false;
  let errorReported = false;
  let sequence = 0;
  let pendingBytes = 0;
  let writtenEvents = 0;
  let droppedEvents = 0;
  const reportError = () => {
    if (errorReported) return;
    errorReported = true;
    try {
      options.onError?.();
    } catch {
      // 日志诊断不能改变业务执行结果。
    }
  };

  return {
    filePath: resolved,
    snapshot: () => ({ writtenEvents, droppedEvents, pendingBytes, failed }),
    write(event) {
      if (closed || failed) return;
      let line: string;
      try {
        // 立即序列化，避免异步写入前事件被调用方修改。
        line =
          JSON.stringify({
            ...traceMetadata(event, secrets),
            loggerId,
            sequence: sequence + 1,
            timestamp: new Date().toISOString(),
          }) + "\n";
      } catch {
        droppedEvents++;
        reportError();
        return;
      }
      const bytes = Buffer.byteLength(line, "utf8");
      if (bytes > maxEventBytes || pendingBytes + bytes > maxPendingBytes) {
        droppedEvents++;
        reportError();
        return;
      }
      sequence++;
      pendingBytes += bytes;
      pending = pending.then(async () => {
        try {
          if (failed) {
            droppedEvents++;
            return;
          }
          await file.appendFile(line, "utf8");
          writtenEvents++;
        } catch {
          failed = true;
          droppedEvents++;
          reportError();
        } finally {
          pendingBytes -= bytes;
        }
      });
    },
    close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        await pending;
        try {
          await file.close();
        } catch {
          failed = true;
          reportError();
        }
      })();
      return closing;
    },
  };
}
