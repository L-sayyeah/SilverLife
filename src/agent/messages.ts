import Type from "typebox";
import { Compile } from "typebox/compile";
import type { AgentMessage } from "./types.ts";
import { IMAGE_LIMITS } from "./images.ts";

export const UserImageSchema = Type.Object(
  {
    id: Type.String({ pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$" }),
    name: Type.String({ minLength: 1, maxLength: 120 }),
    mimeType: Type.Union([Type.Literal("image/jpeg"), Type.Literal("image/png")]),
  },
  { additionalProperties: false },
);

const textMessage = (role: "system" | "user") =>
  Type.Object(
    { role: Type.Literal(role), content: Type.String() },
    { additionalProperties: false },
  );
const validator = Compile(
  Type.Array(
    Type.Union([
      textMessage("system"),
      Type.Object(
        {
          role: Type.Literal("user"),
          content: Type.String(),
          images: Type.Optional(
            Type.Array(UserImageSchema, { minItems: 1, maxItems: IMAGE_LIMITS.perMessage }),
          ),
        },
        { additionalProperties: false },
      ),
      Type.Object(
        {
          role: Type.Literal("assistant"),
          content: Type.Union([Type.String(), Type.Null()]),
          toolCalls: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  id: Type.String({ minLength: 1 }),
                  name: Type.String({ minLength: 1 }),
                  argumentsJson: Type.String(),
                },
                { additionalProperties: false },
              ),
            ),
          ),
        },
        { additionalProperties: false },
      ),
      Type.Object(
        {
          role: Type.Literal("tool"),
          toolCallId: Type.String({ minLength: 1 }),
          name: Type.String({ minLength: 1 }),
          content: Type.String(),
        },
        { additionalProperties: false },
      ),
    ]),
  ),
);

/** 磁盘/缓存恢复或 JS 调用者不能只依赖 TypeScript 类型来确定消息角色。 */
export function assertAgentMessages(value: unknown): asserts value is AgentMessage[] {
  if (!validator.Check(value)) throw new Error("Invalid Agent message structure or role");
}
