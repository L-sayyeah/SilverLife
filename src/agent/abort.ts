// src/agent/abort.ts

export class RunCancelledError extends Error {
  constructor() {
    super("Agent run was cancelled");
    this.name = "RunCancelledError";
  }
}

/**
 * 当 signal 中断时，立即停止等待 task。
 *
 * 注意：该函数不能强制终止不支持取消的底层操作。
 * 应同时把 signal 传递给实际执行任务。
 */
export function raceWithAbort<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return task;
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new RunCancelledError());
    };

    signal.addEventListener("abort", onAbort, {
      once: true,
    });

    // 即使已经取消，也要给 task 安装完成和失败处理器，
    // 避免之后产生未处理的 Promise rejection。
    task.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );

    if (signal.aborted) {
      onAbort();
    }
  });
}
