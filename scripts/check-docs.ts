/**
 * Minimal Markdown relative-link checker for H1.
 * Intentionally not a complete CommonMark parser: links inside code fences,
 * reference-style links and anchors are not fully validated.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const root = process.cwd();
const required = [
  "AGENTS.md",
  "ARCHITECTURE.md",
  "docs/index.md",
  "docs/product/vision.md",
  "docs/product/mvp.md",
  "docs/requirements/health.md",
  "docs/requirements/companion.md",
  "docs/requirements/lifestyle.md",
  "docs/requirements/community.md",
  "docs/decisions/0001-foundation.md",
  "docs/modules/normalize-query.md",
  "docs/plans/TEMPLATE.md",
  "docs/evals/context-navigation.md",
];

const problems: string[] = [];
const markdownFiles: string[] = [];

function collect(directory: string): void {
  if (!existsSync(directory)) return;
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) collect(path);
    else if (item.isFile() && item.name.endsWith(".md")) markdownFiles.push(path);
  }
}

for (const path of required) {
  if (!existsSync(join(root, path))) problems.push(`Missing required file: ${path}`);
}
for (const filename of ["AGENTS.md", "ARCHITECTURE.md"]) {
  const file = join(root, filename);
  if (existsSync(file)) markdownFiles.push(file);
}
collect(join(root, "docs"));

for (const file of markdownFiles) {
  const markdown = readFileSync(file, "utf8");
  // Supports the simple inline links intentionally used in this project.
  const links = /!?\[[^\]\n]*\]\((<[^>\n]+>|[^\s)]+)(?:\s+"[^"]*")?\)/g;
  for (const matched of markdown.matchAll(links)) {
    const raw = matched[1].replace(/^<|>$/g, "");
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) continue;
    const path = raw.split("#")[0].split("?")[0];
    if (!path) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      problems.push(`Invalid URL encoding: ${relative(root, file)} -> ${raw}`);
      continue;
    }
    if (decoded.startsWith("/")) {
      problems.push(`Absolute link is not supported: ${relative(root, file)} -> ${raw}`);
      continue;
    }
    const target = resolve(dirname(file), decoded);
    if (target !== root && !target.startsWith(root + sep)) {
      problems.push(`Link points outside project: ${relative(root, file)} -> ${raw}`);
    } else if (!existsSync(target)) {
      problems.push(`Broken link: ${relative(root, file)} -> ${raw}`);
    }
  }
}

if (problems.length > 0) {
  console.error("H1 documentation check failed:");
  for (const problem of problems) console.error(`- ${problem}`);
  process.exitCode = 1;
} else {
  console.log(`H1 documentation check passed (${markdownFiles.length} Markdown files).`);
}
