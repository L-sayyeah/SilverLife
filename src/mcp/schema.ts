import Type from "typebox";
import { Compile } from "typebox/compile";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);

function checkKeys(value: Record<string, unknown>, supported: readonly string[]): void {
  // default 是注解：允许但不复制、不填充参数，也不改变 required 等验证约束。
  const allowed = new Set(["type", "description", "title", "default", ...supported]);

  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`Unsupported MCP schema keyword: ${key}`);
    }
  }
}

function nonnegativeInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;

  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${field}`);
  }

  return value;
}

function convertSchema(value: unknown, depth: number): Type.TSchema {
  if (depth > 6 || !isObject(value)) {
    throw new Error("Invalid MCP nested schema");
  }

  // 描述仅检查基本类型，不将不可信说明
  // 自动写入模型可见的工具参数文档。
  if (value.description !== undefined && typeof value.description !== "string") {
    throw new Error("Invalid schema description");
  }

  if (value.title !== undefined && typeof value.title !== "string") {
    throw new Error("Invalid schema title");
  }

  // enum
  if (value.enum !== undefined) {
    checkKeys(value, ["enum"]);

    const values = value.enum;

    if (!Array.isArray(values) || values.length === 0 || values.length > 32) {
      throw new Error("Invalid MCP enum");
    }

    const valid = values.every((item) => {
      switch (value.type) {
        case "string":
          return typeof item === "string";
        case "boolean":
          return typeof item === "boolean";
        case "integer":
          return typeof item === "number" && Number.isSafeInteger(item);
        case "number":
          return typeof item === "number" && Number.isFinite(item);
        default:
          return false;
      }
    });

    if (!valid) {
      throw new Error("Invalid MCP enum values");
    }

    const literals = values.map((item) => Type.Literal(item as string | number | boolean));

    return literals.length === 1 ? literals[0]! : Type.Union(literals);
  }

  switch (value.type) {
    case "object": {
      checkKeys(value, ["properties", "required", "additionalProperties"]);

      if (!isObject(value.properties) || Object.keys(value.properties).length > 64) {
        throw new Error("Invalid MCP object properties");
      }

      const required = value.required === undefined ? [] : value.required;

      if (
        !Array.isArray(required) ||
        !required.every((item) => typeof item === "string") ||
        new Set(required).size !== required.length
      ) {
        throw new Error("Invalid required properties");
      }

      const knownKeys = new Set(Object.keys(value.properties));

      if (required.some((key) => !knownKeys.has(key))) {
        throw new Error("Unknown required property");
      }

      const additional = value.additionalProperties;

      if (additional !== undefined && typeof additional !== "boolean") {
        throw new Error("Unsupported additionalProperties");
      }

      const properties: Record<string, Type.TSchema> = Object.create(null);

      for (const [key, schema] of Object.entries(value.properties)) {
        if (forbiddenKeys.has(key) || key.length > 128) {
          throw new Error("Forbidden MCP property name");
        }

        const converted = convertSchema(schema, depth + 1);

        properties[key] = required.includes(key) ? converted : Type.Optional(converted);
      }

      return Type.Object(properties, {
        ...(additional === undefined ? {} : { additionalProperties: additional }),
      });
    }

    case "array": {
      checkKeys(value, ["items", "minItems", "maxItems"]);

      const minItems = nonnegativeInteger(value.minItems, "minItems");

      const maxItems = nonnegativeInteger(value.maxItems, "maxItems");

      if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
        throw new Error("Invalid array length bounds");
      }

      return Type.Array(convertSchema(value.items, depth + 1), {
        ...(minItems === undefined ? {} : { minItems }),
        ...(maxItems === undefined ? {} : { maxItems }),
      });
    }

    case "string": {
      checkKeys(value, ["minLength", "maxLength"]);

      const minLength = nonnegativeInteger(value.minLength, "minLength");

      const maxLength = nonnegativeInteger(value.maxLength, "maxLength");

      if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
        throw new Error("Invalid string length bounds");
      }

      return Type.String({
        ...(minLength === undefined ? {} : { minLength }),
        ...(maxLength === undefined ? {} : { maxLength }),
      });
    }

    case "integer":
    case "number": {
      checkKeys(value, ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);

      const { minimum, maximum, exclusiveMinimum, exclusiveMaximum } = value;

      for (const bound of [minimum, maximum, exclusiveMinimum, exclusiveMaximum]) {
        if (bound !== undefined && (typeof bound !== "number" || !Number.isFinite(bound))) {
          throw new Error("Invalid numeric bound");
        }
      }

      const lower = Math.max(
        typeof minimum === "number" ? minimum : -Infinity,
        typeof exclusiveMinimum === "number" ? exclusiveMinimum : -Infinity,
      );
      const upper = Math.min(
        typeof maximum === "number" ? maximum : Infinity,
        typeof exclusiveMaximum === "number" ? exclusiveMaximum : Infinity,
      );
      if (
        lower > upper ||
        (lower === upper && (exclusiveMinimum === lower || exclusiveMaximum === upper))
      ) {
        throw new Error("Invalid numeric bounds");
      }

      const options = {
        ...(typeof minimum === "number" ? { minimum } : {}),
        ...(typeof maximum === "number" ? { maximum } : {}),
        ...(typeof exclusiveMinimum === "number" ? { exclusiveMinimum } : {}),
        ...(typeof exclusiveMaximum === "number" ? { exclusiveMaximum } : {}),
      };

      return value.type === "integer" ? Type.Integer(options) : Type.Number(options);
    }

    case "boolean":
      checkKeys(value, []);
      return Type.Boolean();

    default:
      throw new Error(`Unsupported MCP schema type: ${String(value.type)}`);
  }
}

export function toToolParameters(remoteSchema: unknown): ReturnType<typeof Type.Object> {
  const serialized = JSON.stringify(remoteSchema);

  if (!serialized || Buffer.byteLength(serialized, "utf8") > 16 * 1024) {
    throw new Error("MCP input schema too large");
  }

  if (!isObject(remoteSchema) || remoteSchema.type !== "object") {
    throw new Error("MCP root schema must be object");
  }

  // 只转换下述方言共有的受支持子集；声明不代表接受该方言的所有关键字。
  const { $schema: dialect, ...definition } = remoteSchema;
  if (
    dialect !== undefined &&
    dialect !== "http://json-schema.org/draft-07/schema#" &&
    dialect !== "https://json-schema.org/draft/2020-12/schema"
  ) {
    throw new Error("Unsupported MCP schema dialect");
  }

  const schema = convertSchema(definition, 0);

  // 验证 TypeBox 能编译该 Schema
  Compile(schema);

  return schema as ReturnType<typeof Type.Object>;
}
