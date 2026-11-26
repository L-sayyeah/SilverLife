import { fileURLToPath } from "node:url";
import { config } from "dotenv";

export const PROJECT_ENV_PATH = fileURLToPath(new URL("../../.env", import.meta.url));

/** 仅由应用/脚本入口显式调用；终端变量（含空字符串）优先于项目 .env。 */
export function loadProjectEnv(
  filePath = PROJECT_ENV_PATH,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { error } = config({
    path: filePath,
    processEnv: env,
    override: false,
    quiet: true,
    debug: false,
    encoding: "utf8",
  });
  // 允许仅使用终端变量或 CI 注入；已有文件不可读时不能静默继续。
  if (error && error.code !== "ENOENT")
    throw new Error("项目 .env 加载失败，请检查文件路径和读取权限");
}
