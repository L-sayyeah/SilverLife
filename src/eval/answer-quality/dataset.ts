import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import Type from "typebox";
import { Compile } from "typebox/compile";
import type { AnswerCase, AnswerExpectation } from "./types.ts";

const id = Type.String({ pattern: "^[FT][0-9]{2}$" });
const casesValidator = Compile(
  Type.Object(
    {
      version: Type.Literal(1),
      cases: Type.Array(
        Type.Object(
          {
            id,
            category: Type.Union([Type.Literal("food"), Type.Literal("travel")]),
            turns: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), {
              minItems: 1,
              maxItems: 4,
            }),
            fixture: Type.Union(
              ["normal", "no_match", "partial", "injection", "route_error"].map((x) =>
                Type.Literal(x),
              ),
            ),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 200 },
      ),
    },
    { additionalProperties: false },
  ),
);
const expectedValidator = Compile(
  Type.Object(
    {
      version: Type.Literal(1),
      expected: Type.Array(
        Type.Object(
          {
            id,
            outcome: Type.Union(
              [
                "menu",
                "recipes",
                "route",
                "place_choices",
                "clarification",
                "no_match",
                "failure",
              ].map((x) => Type.Literal(x)),
            ),
            peopleCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
            preferences: Type.Optional(
              Type.Array(Type.String({ maxLength: 100 }), { maxItems: 5 }),
            ),
            mode: Type.Optional(
              Type.Union(["walking", "transit", "driving"].map((x) => Type.Literal(x))),
            ),
            origin: Type.Optional(Type.String({ maxLength: 200 })),
            destination: Type.Optional(Type.String({ maxLength: 200 })),
            partial: Type.Optional(Type.Boolean()),
            departureDate: Type.Optional(Type.String({ maxLength: 10 })),
            departureTime: Type.Optional(Type.String({ maxLength: 8 })),
            maxMcpCalls: Type.Integer({ minimum: 0, maximum: 30 }),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 200 },
      ),
    },
    { additionalProperties: false },
  ),
);

export const hashEvidence = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export async function loadAnswerDataset(root = path.resolve("evals/answer-quality")) {
  const [a, b] = await Promise.all([
    readFile(path.join(root, "cases.json"), "utf8"),
    readFile(path.join(root, "expected.json"), "utf8"),
  ]);
  const inputs: unknown = JSON.parse(a),
    gold: unknown = JSON.parse(b);
  if (!casesValidator.Check(inputs) || !expectedValidator.Check(gold))
    throw new Error("ANSWER_DATASET_INVALID");
  const cases = (inputs as { cases: AnswerCase[] }).cases,
    expected = (gold as { expected: AnswerExpectation[] }).expected;
  if (
    new Set(cases.map((x) => x.id)).size !== cases.length ||
    new Set(expected.map((x) => x.id)).size !== expected.length ||
    cases.length !== expected.length ||
    cases.some((c) => !expected.some((e) => e.id === c.id))
  )
    throw new Error("ANSWER_DATASET_IDS_INVALID");
  return {
    cases,
    expected: new Map(expected.map((e) => [e.id, e])),
    hash: hashEvidence({ inputs, gold }),
  };
}
