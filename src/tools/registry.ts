import Type from "typebox";
import { Compile } from "typebox/compile";

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Type.TSchema;
}

export interface ToolExecutionContext {
  signal?: AbortSignal;
  /** 仅由可信确认入口提供，不属于模型参数。 */
  actionId?: string;
  actionVersion?: number;
}

export type ToolOutcome =
  | {
      ok: true;
      data: unknown;
    }
  | {
      ok: false;
      executionStatus?: "unknown" | "not_started";
      retryable?: false;
      error: {
        code: string;
        message: string;
        details?: Array<{
          path: string;
          message: string;
        }>;
      };
    };

/** 工具实现可显式提供已脱敏的失败码和固定提示；其他异常仍隐藏细节。 */
export class ToolExecutionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** 工具明确知道没有产生外部副作用时传 "not_started"，避免误记为未知写入。 */
    readonly executionStatus: "not_started" | "unknown" = "unknown",
  ) {
    super(message);
    this.name = "ToolExecutionError";
    if (!/^[A-Z0-9_]{1,64}$/.test(code)) throw new Error("Invalid tool execution error code");
  }
}

export interface RegisteredTool {
  name: string;
  description: string;
  parameters: Type.TSchema;
  deferredConfirmation?: boolean;
  /** 由可信应用显式开启，仅可用于 Policy 允许的只读工具。 */
  resultCache?: { ttlMs: number; shouldCache(data: unknown): boolean };

  //接受不可信参数，返回结果
  invoke(input: unknown, context?: ToolExecutionContext): Promise<ToolOutcome>;
}

// 定义工具：Schema 与 TypeScript 类型关联
export function defineTool<S extends Type.TSchema>(config: {
  name: string;
  description: string;
  parameters: S;
  execute: (input: Type.Static<S>, context: ToolExecutionContext) => Promise<unknown> | unknown;
}): RegisteredTool {
  // 每个工具定义时只编译一次
  const validator = Compile(config.parameters);

  return {
    name: config.name,
    description: config.description,
    parameters: config.parameters,

    async invoke(input: unknown, context: ToolExecutionContext): Promise<ToolOutcome> {
      // 1. 运行时参数校验
      if (!validator.Check(input)) {
        return {
          ok: false,
          executionStatus: "not_started",
          error: {
            code: "INVALID_ARGUMENTS",
            message: "Tool arguments failed validation.",
            details: validator
              .Errors(input)
              .slice(0, 3)
              .map((error) => ({
                path: error.instancePath || "/",
                message: error.message,
              })),
          },
        };
      }

      // 2. 参数合法，执行实际函数
      try {
        const data = await config.execute(input as Type.Static<S>, context);

        return {
          ok: true,
          data,
        };
      } catch (error) {
        return {
          ok: false,
          executionStatus: error instanceof ToolExecutionError ? error.executionStatus : "unknown",
          error: {
            code: error instanceof ToolExecutionError ? error.code : "EXECUTION_FAILED",
            message: error instanceof ToolExecutionError ? error.message : "Tool execution failed.",
          },
        };
      }
    },
  };
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(tool.name)) {
      throw new Error(`Invalid tool name: ${tool.name}`);
    }

    if (this.tools.has(tool.name)) {
      throw new Error(`Duplicate tool: ${tool.name}`);
    }

    this.tools.set(tool.name, tool);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  listSpecs() {
    return [...this.tools.values()].map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }
}
