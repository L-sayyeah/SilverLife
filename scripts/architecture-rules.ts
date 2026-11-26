import path from "node:path";
import * as ts from "typescript";

export interface SourceInput {
  path: string;
  source: string;
}

export interface ArchitectureViolation {
  file: string;
  line: number;
  code: "ARCH_DEPENDENCY" | "TOOL_EXECUTION_BYPASS" | "REQUIRED_TEST_MISSING";
  message: string;
}

type ModuleName = "policy" | "tools" | "agent" | "llm" | "app";

const forbiddenDependencies: Partial<Record<ModuleName, readonly ModuleName[]>> = {
  policy: ["agent", "tools", "llm", "app"],
  tools: ["llm", "app"],
  agent: ["app"],
  llm: ["app"],
};

export const REQUIRED_TEST_FILES = [
  "tests/policy.test.ts",
  "tests/policy-approval.test.ts",
  "tests/tool-executor.test.ts",
  "tests/agent-runtime.test.ts",
  "tests/run-state.test.ts",
  "tests/context.test.ts",
  "tests/architecture-rules.test.ts",
  "tests/workflow-runner.test.ts",
  "tests/workflow-registry.test.ts",
  "tests/h3-runtime-integration.test.ts",
  "tests/workflow-llm.test.ts",
  "tests/workflow-checkpoint.test.ts",
  "tests/session-memory.test.ts",
  "tests/runtime-reliability.test.ts",
  "tests/tool-policy-safety.test.ts",
  "tests/workflow-memory-reliability.test.ts",
  "tests/context-injection.test.ts",
  "tests/observability.test.ts",
  "tests/release-gate.test.ts",
] as const;

function normalizeFilePath(file: string): string {
  return path.posix.normalize(file.replaceAll("\\", "/"));
}

function getModuleName(file: string): ModuleName | null {
  const parts = file.split("/");
  if (parts[0] !== "src") {
    return null;
  }

  const moduleName = parts[1];
  switch (moduleName) {
    case "policy":
    case "tools":
    case "agent":
    case "llm":
    case "app":
      return moduleName;
    default:
      return null;
  }
}

function resolveRelativeImport(importer: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return null;
  }

  return path.posix
    .normalize(path.posix.join(path.posix.dirname(importer), specifier))
    .replace(/\.(js|mjs|cjs|ts|tsx|mts|cts)$/, "");
}

function isInvokeCall(node: ts.CallExpression): boolean {
  const expression = node.expression;
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text === "invoke";
  }
  return (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression) &&
    expression.argumentExpression.text === "invoke"
  );
}

/** Inspect TypeScript source in memory without reading or changing project files. */
export function checkArchitecture(files: readonly SourceInput[]): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];

  for (const input of files) {
    const file = normalizeFilePath(input.path);
    if (!file.startsWith("src/")) {
      continue;
    }

    const sourceModule = getModuleName(file);
    const sourceFile = ts.createSourceFile(
      file,
      input.source,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    function report(node: ts.Node, code: ArchitectureViolation["code"], message: string): void {
      const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      violations.push({ file, line: position.line + 1, code, message });
    }

    function checkImport(specifier: string, node: ts.Node): void {
      if (!sourceModule) {
        return;
      }
      const resolved = resolveRelativeImport(file, specifier);
      const targetModule = resolved ? getModuleName(resolved) : null;
      if (targetModule && forbiddenDependencies[sourceModule]?.includes(targetModule)) {
        report(
          node,
          "ARCH_DEPENDENCY",
          `${sourceModule} must not depend on ${targetModule}: ${specifier}`,
        );
      }
    }

    function visit(node: ts.Node): void {
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        checkImport(node.moduleSpecifier.text, node);
      }

      if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        checkImport(node.moduleSpecifier.text, node);
      }

      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        checkImport(node.moduleReference.expression.text, node);
      }

      if (ts.isCallExpression(node)) {
        const argument = node.arguments[0];
        if (
          node.arguments.length === 1 &&
          argument &&
          ts.isStringLiteralLike(argument) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          checkImport(argument.text, node);
        }

        if (file !== "src/tools/executor.ts" && isInvokeCall(node)) {
          report(
            node,
            "TOOL_EXECUTION_BYPASS",
            "Direct invoke() is forbidden outside ToolExecutor",
          );
        }
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);
  }

  return violations;
}

export function checkRequiredTests(
  existingFiles: readonly string[],
  requiredFiles: readonly string[] = REQUIRED_TEST_FILES,
): ArchitectureViolation[] {
  const existing = new Set(existingFiles.map(normalizeFilePath));
  return requiredFiles
    .map(normalizeFilePath)
    .filter((file) => !existing.has(file))
    .map((file) => ({
      file,
      line: 1,
      code: "REQUIRED_TEST_MISSING" as const,
      message: "Required test file is missing",
    }));
}
