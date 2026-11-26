// 定义消息类型
export interface ToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export type AgentMessage =
  | {
      role: "system";
      content: string;
    }
  | { role: "user"; content: string; images?: import("./images.ts").UserImage[] }
  | {
      role: "assistant";
      content: string | null;
      toolCalls?: ToolCall[];
    }
  | {
      role: "tool";
      toolCallId: string;
      name: string;
      content: string;
    };

export type ModelResponse =
  | {
      type: "final";
      content: string;
    }
  | {
      type: "tool_calls";
      calls: ToolCall[];
      content?: string | null;
    };
