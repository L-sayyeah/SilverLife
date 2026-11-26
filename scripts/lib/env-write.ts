import { readFile, writeFile, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PROJECT_ENV_PATH } from "../../src/config/env.ts";

/** Explicit setup commands only; credentials are written locally, never printed. */
export async function writeEnv(values: Record<string, string>) {
  let content = await readFile(PROJECT_ENV_PATH, "utf8");
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Z][A-Z0-9_]+$/.test(key) || /[\r\n\0]/.test(value))
      throw new Error("INVALID_ENV_VALUE");
    const line = `${key}=${value}`,
      re = new RegExp(`^${key}=.*$`, "gm");
    content = re.test(content)
      ? content.replace(re, () => line)
      : content.replace(/\s*$/, "\n") + line + "\n";
  }
  const temporary = PROJECT_ENV_PATH + `.setup-${randomUUID()}`;
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, PROJECT_ENV_PATH);
}
