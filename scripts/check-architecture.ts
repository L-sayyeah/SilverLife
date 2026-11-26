import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkArchitecture,
  checkRequiredTests,
  REQUIRED_TEST_FILES,
  type SourceInput,
} from "./architecture-rules.ts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function collectSources(directory: string): SourceInput[] {
  if (!existsSync(directory)) {
    throw new Error(`Source directory not found: ${directory}`);
  }

  const sources: SourceInput[] = [];
  function walk(current: string): void {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (
        entry.isFile() &&
        (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
        !entry.name.endsWith(".d.ts")
      ) {
        sources.push({
          path: relative(projectRoot, absolute).split(sep).join("/"),
          source: readFileSync(absolute, "utf8"),
        });
      }
    }
  }

  walk(directory);
  return sources;
}

const sources = collectSources(join(projectRoot, "src"));
const existingTests = REQUIRED_TEST_FILES.filter((file) => existsSync(join(projectRoot, file)));
const violations = [...checkArchitecture(sources), ...checkRequiredTests(existingTests)];

if (violations.length > 0) {
  console.error(`Architecture check failed: ${violations.length} violation(s)`);
  for (const violation of violations) {
    console.error(`${violation.file}:${violation.line} [${violation.code}] ${violation.message}`);
  }
  process.exitCode = 1;
} else {
  console.log(`Architecture check passed. Scanned ${sources.length} source files.`);
}
