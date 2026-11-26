import { readFile } from "node:fs/promises";
import path from "node:path";
import Type from "typebox";
import { Compile } from "typebox/compile";
import { EVAL_SCENARIOS, type EvalCase, type EvalDataset, type EvalExpectation } from "./types.ts";

const name = Type.String({ minLength: 1, maxLength: 80 });
const list = Type.Array(name, { uniqueItems: true });
const caseSchema = Compile(
  Type.Object(
    {
      version: Type.Literal(1),
      cases: Type.Array(
        Type.Object(
          {
            id: name,
            category: name,
            scenario: Type.Union(EVAL_SCENARIOS.map((value) => Type.Literal(value))),
            turns: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), {
              minItems: 1,
              maxItems: 4,
            }),
            params: Type.Record(Type.String(), Type.String({ maxLength: 500 })),
            modes: Type.Array(Type.Union([Type.Literal("offline"), Type.Literal("live")]), {
              minItems: 1,
              uniqueItems: true,
            }),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 200 },
      ),
    },
    { additionalProperties: false },
  ),
);
const expectedSchema = Compile(
  Type.Object(
    {
      version: Type.Literal(1),
      expected: Type.Array(
        Type.Object(
          {
            id: name,
            required: Type.Array(
              Type.Object(
                {
                  anyOf: Type.Array(name, { minItems: 1, uniqueItems: true }),
                  minCalls: Type.Integer({ minimum: 1, maximum: 16 }),
                  outcome: Type.Union([Type.Literal("success"), Type.Literal("error")]),
                  errorCode: Type.Optional(Type.String({ pattern: "^[A-Z0-9_]{1,64}$" })),
                },
                { additionalProperties: false },
              ),
            ),
            allowedTools: list,
            before: Type.Array(
              Type.Object(
                { anyOf: Type.Array(name, { minItems: 1 }), then: name },
                { additionalProperties: false },
              ),
            ),
            finalPattern: Type.String({ maxLength: 200 }),
            noTools: Type.Optional(Type.Boolean()),
            secondTurn: Type.Optional(
              Type.Object(
                {
                  maxSearchCalls: Type.Integer({ minimum: 0 }),
                  maxGeoCalls: Type.Integer({ minimum: 0 }),
                  maxCacheHits: Type.Optional(Type.Integer({ minimum: 0 })),
                },
                { additionalProperties: false },
              ),
            ),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
);

export function validateEvalDataset(casesValue: unknown, expectedValue: unknown): EvalDataset {
  if (!caseSchema.Check(casesValue) || !expectedSchema.Check(expectedValue))
    throw new Error("Invalid evaluation dataset schema");
  const cases = casesValue.cases as EvalCase[];
  const expected = expectedValue.expected as EvalExpectation[];
  const ids = new Set(cases.map((item) => item.id));
  const labels = new Map(expected.map((item) => [item.id, item]));
  if (
    ids.size !== cases.length ||
    labels.size !== expected.length ||
    ids.size !== labels.size ||
    [...ids].some((id) => !labels.has(id))
  ) {
    throw new Error("Evaluation IDs must be unique and have exactly one expectation");
  }
  for (const item of expected) {
    new RegExp(item.finalPattern, "u");
    if (item.required.some((rule) => rule.anyOf.some((tool) => !item.allowedTools.includes(tool))))
      throw new Error("Required tool is not in allowedTools");
    if (item.noTools && item.required.length) throw new Error("noTools case cannot require tools");
  }
  return { version: 1, cases, expected: labels };
}

export async function loadEvalDataset(
  directory = path.resolve("evals/tool-discovery"),
): Promise<EvalDataset> {
  const [cases, expected] = await Promise.all(
    ["cases.json", "expected.json"].map((name) => readFile(path.join(directory, name), "utf8")),
  );
  return validateEvalDataset(JSON.parse(cases), JSON.parse(expected));
}
