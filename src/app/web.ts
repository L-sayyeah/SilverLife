import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../config/env.ts";
import {
  readMemoryDatabaseOptions,
  readTestDatabaseOptions,
} from "../memory/persistence/config.ts";
import { bindPersistentMemory } from "./persistent-memory.ts";
import { PgMemoryDatabase } from "../memory/persistence/database.ts";
import { PgSessionRepository } from "../memory/persistence/session-repository.ts";
import { migrateDomains } from "../domains/persistence/migrations.ts";
import { prepareRuntimeFactory } from "./runtime-factory.ts";
import { ChatApplication } from "./chat-application.ts";
import { createChatServer } from "./chat-server.ts";
import { createFileTraceLogger } from "../observability/trace.ts";
import type { LLMProvider } from "../llm/provider.ts";
import { startupFailureDetails, mcpServiceWarnings } from "./startup-errors.ts";
import { McpDiscoveryError } from "../mcp/harness.ts";
import { pushConfig } from "../domains/reminders/push.ts";
import { remoteWebConfig, WebAuth } from "./web-auth.ts";
import { readRouteMapKey } from "./route-map.ts";

loadProjectEnv();
const demo = process.env.WEB_DEMO_MODE === "1";
const demoProvider: LLMProvider = {
  async generate(messages) {
    const last = messages.at(-1);
    if (last?.role === "tool") {
      const result = JSON.parse(last.content);
      return {
        type: "final",
        content:
          result.data?.status === "pending_confirmation"
            ? "请核对计划或记录卡片，确认后才会保存。"
            : result.ok
              ? "操作已处理，请查看返回的记录。"
              : "没有保存计划，请补充或核对日期、时间和提醒设置。",
      };
    }
    const input = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const date =
      /(下下周[一二三四五六日天]|下周[一二三四五六日天]|[本这]周[一二三四五六日天]|今天|明天|后天|\d{4}-\d{2}-\d{2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号])/.exec(
        input,
      )?.[0];
    if (/备忘录|日记|记一下|记一件/.test(input))
      return {
        type: "tool_calls",
        calls: [
          {
            id: randomUUID(),
            name: "createNote",
            argumentsJson: JSON.stringify({
              title: input.includes("日记") ? "我的日记" : "我的备忘录",
              content: input,
              kind: input.includes("日记") ? "diary" : "memo",
              ...(date ? { dateExpression: date } : {}),
            }),
          },
        ],
      };
    const time =
      /(?:[01]?\d|2[0-3]):[0-5]\d|(?:早上|上午|中午|下午|晚上|傍晚)?[零〇一二两三四五六七八九十\d]{1,3}[点时](?:半|[零一二三四五六七八九十\d]{1,3}分?)?/.exec(
        input,
      )?.[0];
    if (input.includes("提醒") && (!date || !time))
      return {
        type: "final",
        content:
          "请告诉我具体日期和时刻，例如“明天上午9点准时提醒我上课”。没有具体时刻时，可以先保存当天计划。",
      };
    if (date && /计划|安排|去.+游玩|去.+公园|提醒/.test(input))
      return {
        type: "tool_calls",
        calls: [
          {
            id: randomUUID(),
            name: "createCalendarEvent",
            argumentsJson: JSON.stringify({
              title: input.slice(0, 180),
              dateExpression: date,
              ...(time ? { time } : {}),
              ...(input.includes("提醒")
                ? { reminderMinutesBefore: Number(/提前\s*(\d+)\s*分钟/.exec(input)?.[1] ?? 0) }
                : {}),
              ...(/北海公园/.test(input) ? { location: "北海公园" } : {}),
            }),
          },
        ],
      };
    return {
      type: "final",
      content: `这是演示模式，用来体验聊天、会话保存和记忆管理。\n\n我收到了你的消息：“${input}”\n\n关闭 WEB_DEMO_MODE 后，会使用 .env 中配置的真实模型和 MCP 工具。`,
    };
  },
};

async function main() {
  const port = process.env.WEB_PORT ? Number(process.env.WEB_PORT) : 3210;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_WEB_PORT");
  const configured = Boolean(process.env.DATABASE_URL?.trim() || process.env.DB_HOST?.trim());
  const remote = remoteWebConfig(),
    push = pushConfig();
  if (remote && !configured) throw new Error("REMOTE_REQUIRES_DATABASE");
  const logger =
    process.env.AGENT_TRACE === "1"
      ? await createFileTraceLogger(
          process.env.AGENT_TRACE_FILE?.trim() || path.resolve("logs", `web-${randomUUID()}.jsonl`),
        )
      : undefined;
  let readiness = "loading";
  let startupMessage: string | undefined;
  let serviceWarnings: string[] = [];
  const factory = prepareRuntimeFactory({
    demoReminders: false,
    cacheGeocodes: !remote,
    allowPartialMcp: true,
    ...(demo ? { provider: demoProvider, offline: true } : {}),
  });
  void factory.then(
    (runtime) => {
      readiness = "ready";
      serviceWarnings = mcpServiceWarnings(runtime.mcpReports);
      if (serviceWarnings.length) {
        const failure = startupFailureDetails(new McpDiscoveryError(runtime.mcpReports));
        console.warn(
          `[Web] ${failure.consoleMessage.replace(/^MCP 初始化失败/u, "部分 MCP 服务暂不可用")}`,
        );
        console.warn(
          "[Web] 已暂停故障服务，其余工具与聊天功能已就绪。恢复远端服务后重启网页服务可重新发现工具。",
        );
      }
    },
    (error: unknown) => {
      readiness = "failed";
      const failure = startupFailureDetails(error);
      startupMessage = failure.userMessage;
      console.error(`[Web] ${failure.consoleMessage}`);
    },
  );
  const owner = process.env.WEB_USER_ID?.trim() || "local_user";
  let database: Promise<PgMemoryDatabase> | undefined;
  const openDatabase = async () => {
    const db = new PgMemoryDatabase(
      process.env.WEB_TEST_DATABASE === "1"
        ? readTestDatabaseOptions()
        : readMemoryDatabaseOptions(),
    );
    try {
      await db.migrate();
      await migrateDomains(db);
      if (!remote || remote.hash) await new PgSessionRepository(db).registerUser(owner);
      return db;
    } catch (error) {
      await db.close();
      throw error;
    }
  };
  const storage = () =>
    (database ??= openDatabase().catch((error) => {
      database = undefined;
      throw error;
    }));
  const apps = new Map<string, ChatApplication>();
  const appForUser = (userId: string) => {
    let app = apps.get(userId);
    if (!app) {
      app = new ChatApplication({
        factory,
        sharedFactory: true,
        pushPublicKey: push?.publicKey,
        timeZone: process.env.WEB_TIME_ZONE?.trim() || "Asia/Shanghai",
        trace: (event) => logger?.write(event),
        memory: configured ? async () => bindPersistentMemory(await storage(), userId) : undefined,
      });
      apps.set(userId, app);
    }
    return app;
  };
  const closeApps = async () => {
    await Promise.all([...apps.values()].map((app) => app.close()));
  };
  const closeResources = async () => {
    await (await factory.catch(() => undefined))?.close();
    await (await database?.catch(() => undefined))?.close();
    await logger?.close();
  };
  const web = createChatServer({
    publicDir: path.join(path.dirname(PROJECT_ENV_PATH), "web"),
    demo,
    readiness: () => readiness,
    startupMessage: () => startupMessage,
    serviceWarnings: () => serviceWarnings,
    routeMapKey: readRouteMapKey(),
    ...(remote
      ? {
          remote: {
            origin: remote.origin,
            signup: remote.signup,
            auth: new WebAuth(
              storage,
              remote.hash ? { owner, hash: remote.hash, login: remote.login } : undefined,
            ),
            appForUser,
            close: closeApps,
          },
        }
      : { app: appForUser(owner) }),
  });
  try {
    const url = await web.listen(port);
    console.log(`[Web] SilverLife 聊天窗口：${remote?.origin ?? url}${web.accessPath}`);
    if (!remote)
      console.log(
        "[Web] 上面的链接包含本次启动的访问令牌；请勿转发或截图。重启服务后会生成新令牌。",
      );
    if (demo) console.log("[Web] 当前为演示模式，不调用真实模型或 MCP。");
    let shuttingDown = false;
    const stop = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void web
        .close()
        .finally(closeResources)
        .catch(() => {
          process.exitCode = 1;
        });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    await closeApps();
    await closeResources();
    throw error;
  }
}
await main().catch(() => {
  console.error("[Web] 启动失败，请检查配置和端口占用。");
  process.exitCode = 1;
});
