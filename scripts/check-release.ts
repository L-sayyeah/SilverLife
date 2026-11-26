import path from "node:path";
import { fileURLToPath } from "node:url";
import { runReleaseGate } from "../src/eval/release.ts";

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  let output = path.join(root, "evals/release/reports");
  const args = process.argv.slice(2).filter((value) => value !== "--");
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--help") {
      console.log(
        "pnpm release:check [--out DIRECTORY]\nRuns pnpm check and all five offline H5 suites. Partial runs cannot approve release.",
      );
      return;
    }
    const value = args[++index];
    if (flag !== "--out" || !value || value.startsWith("--"))
      throw new Error("Invalid release option");
    output = path.resolve(value);
  }
  console.log("[Release] Offline engineering gate; no .env loading or live service calls");
  const { report, directory } = await runReleaseGate({
    root,
    output,
    onStage: (id, state) => console.log(`[Release] ${id}: ${state}`),
  });
  const passed = report.suites.reduce((total, suite) => total + suite.passedCases, 0);
  const expected = report.suites.reduce((total, suite) => total + suite.expectedCases, 0);
  console.log(`[Release] ${report.status}; ${passed}/${expected} fault contracts passed`);
  console.log(`[Release] JSON: ${path.join(directory, "release.json")}`);
  console.log(`[Release] Markdown: ${path.join(directory, "release.md")}`);
  if (report.status !== "PASS") process.exitCode = 1;
}

await main().catch(() => {
  console.error(
    "[Release] Gate could not finish. No release approval; check paths and use pnpm release:check --help.",
  );
  process.exitCode = 1;
});
