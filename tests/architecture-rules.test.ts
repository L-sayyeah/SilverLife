import { describe, expect, it } from "vitest";

import {
  checkArchitecture,
  checkRequiredTests,
  REQUIRED_TEST_FILES,
  type SourceInput,
} from "../scripts/architecture-rules.ts";

describe("architecture rules", () => {
  it("allows existing dependency directions and ToolExecutor invocation", () => {
    const files: SourceInput[] = [
      {
        path: "src/agent/runtime.ts",
        source: 'import { ToolExecutor } from "../tools/executor.js";',
      },
      {
        path: "src/tools/executor.ts",
        source: 'import { PolicyEngine } from "../policy/engine.ts"; tool.invoke({});',
      },
      {
        path: "src/llm/summarizer.ts",
        source: 'import type { SummaryRequest } from "../agent/compaction.js";',
      },
      {
        path: "src/app/cli.ts",
        source: 'import { AgentRuntime } from "../agent/runtime.ts";',
      },
    ];

    expect(checkArchitecture(files)).toEqual([]);
  });

  it.each([
    ["policy", "agent"],
    ["policy", "tools"],
    ["policy", "llm"],
    ["policy", "app"],
    ["tools", "llm"],
    ["tools", "app"],
    ["agent", "app"],
    ["llm", "app"],
  ] as const)("rejects %s importing %s", (sourceModule, targetModule) => {
    const violations = checkArchitecture([
      {
        path: `src/${sourceModule}/bad.ts`,
        source: `import "../${targetModule}/module.js";`,
      },
    ]);

    expect(violations).toMatchObject([
      { code: "ARCH_DEPENDENCY", file: `src/${sourceModule}/bad.ts`, line: 1 },
    ]);
  });

  it("checks exports, dynamic imports, require, and import assignments", () => {
    const source = [
      'export { value } from "../tools/module.js";',
      'const lazy = import("../agent/module.ts");',
      'const legacy = require("../llm/module.js");',
      'import app = require("../app/module.js");',
    ].join("\n");

    expect(
      checkArchitecture([{ path: "src/policy/bad.ts", source }]).map((violation) => violation.line),
    ).toEqual([1, 2, 3, 4]);
  });

  it.each(["tool.invoke({})", 'tool["invoke"]({})', "tool?.invoke({})"])(
    "detects direct invocation: %s",
    (expression) => {
      const violations = checkArchitecture([
        { path: "src/app/unsafe.ts", source: `async function run() { ${expression}; }` },
      ]);

      expect(violations.map((violation) => violation.code)).toContain("TOOL_EXECUTION_BYPASS");
    },
  );

  it("ignores comments, ordinary strings, and files outside src", () => {
    expect(
      checkArchitecture([
        {
          path: "src/app/example.ts",
          source: '// tool.invoke({})\nconst example = "tool.invoke({})";',
        },
        {
          path: "tests/example.ts",
          source: 'tool.invoke({}); import "../src/app/cli.ts";',
        },
      ]),
    ).toEqual([]);
  });

  it("normalizes Windows paths before checking dependencies", () => {
    expect(
      checkArchitecture([
        { path: "src\\policy\\bad.ts", source: 'import "../tools/executor.js";' },
      ]),
    ).toMatchObject([{ file: "src/policy/bad.ts", code: "ARCH_DEPENDENCY" }]);
  });

  it("reports missing required tests with a dedicated code", () => {
    expect(
      checkRequiredTests(["tests/policy.test.ts"], ["tests/policy.test.ts", "tests/x.ts"]),
    ).toEqual([
      {
        file: "tests/x.ts",
        line: 1,
        code: "REQUIRED_TEST_MISSING",
        message: "Required test file is missing",
      },
    ]);
    expect(REQUIRED_TEST_FILES).toContain("tests/architecture-rules.test.ts");
  });
});
