import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ChatApplication, ChatError } from "./chat-application.ts";
import type { PutProfileFact, ProfileFactKey } from "../memory/profile/types.ts";
import { AgendaError } from "../domains/agenda/types.ts";
import type { WebAuth } from "./web-auth.ts";
import { Compile } from "typebox/compile";
import { RouteSelectionSchema } from "../domains/travel/selection.ts";
import { FormSubmissionSchema } from "../domains/task-form.ts";
import { fetchRouteMap, routeMapUrl } from "./route-map.ts";
import { decodeImageUploads, ImageInputError } from "../memory/image-input.ts";
const selectionValidator = Compile(RouteSelectionSchema);
const formSubmissionValidator = Compile(FormSubmissionSchema);

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}

function unauthorized(response: ServerResponse, request: IncomingMessage) {
  const acceptsHtml = (request.headers.accept ?? "").includes("text/html");
  if (!acceptsHtml) return json(response, { error: { code: "UNAUTHORIZED" } }, 401);
  response.writeHead(401, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(
    "<!doctype html><meta charset=utf-8><title>SilverLife</title>" +
      "<p>需要本次启动的访问链接。请查看运行 <code>pnpm web</code> 的终端，使用其中带 token 的地址打开。</p>",
  );
}

async function body(
  request: IncomingMessage,
  maxBytes = 64 * 1024,
): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.startsWith("application/json"))
    throw new ChatError("JSON_REQUIRED", 415);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new ChatError("REQUEST_TOO_LARGE", 413);
    chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ChatError("INVALID_JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ChatError("INVALID_REQUEST");
  return value as Record<string, unknown>;
}

/** Loopback only, exact Host/Origin, startup bearer cookie and CSRF header; no CORS. */
export function createChatServer(
  options: {
    publicDir: string;
    demo?: boolean;
    readiness?: () => string;
    startupMessage?: () => string | undefined;
    serviceWarnings?: () => readonly string[];
    routeMapKey?: string;
    mapFetch?: typeof fetch;
    /** 可信启动入口注入；未提供时本地模式自动生成。远程模式不使用。 */
    accessToken?: string;
  } & (
    | { app: ChatApplication; remote?: never }
    | {
        app?: never;
        remote: {
          origin: string;
          auth: WebAuth;
          signup?: boolean;
          appForUser: (userId: string) => ChatApplication;
          close: () => Promise<void>;
        };
      }
  ),
) {
  const key = randomBytes(32).toString("hex");
  const csrf = randomBytes(32).toString("hex");
  const cookie = `silverlife_local=${key}; HttpOnly; SameSite=Strict; Path=/`;
  const cookieName = options.remote ? "__Host-silverlife_session" : "silverlife_local";
  const accessToken = options.remote
    ? null
    : (options.accessToken ?? randomBytes(32).toString("hex"));
  if (accessToken !== null && !/^[a-f0-9]{32,128}$/u.test(accessToken))
    throw new Error("Invalid web access token");
  const equal = (value: string | undefined, expected: string) =>
    typeof value === "string" &&
    Buffer.byteLength(value) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(value), Buffer.from(expected));
  let closing = false;
  const server = createServer((request, response) => {
    void handle(request, response);
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    try {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      const allowed = options.remote
        ? [new URL(options.remote.origin).host]
        : [`127.0.0.1:${port}`, `localhost:${port}`];
      const host = request.headers.host;
      if (!host || !allowed.includes(host)) throw new ChatError("INVALID_HOST", 403);
      const origin = request.headers.origin;
      const expectedOrigin = options.remote?.origin ?? `http://${host}`;
      if (origin && origin !== expectedOrigin) throw new ChatError("INVALID_ORIGIN", 403);
      const url = new URL(request.url ?? "/", expectedOrigin);
      const method = request.method ?? "GET";
      const files: Record<string, [string, string]> = {
        "/images.js": ["images.js", "text/javascript; charset=utf-8"],
        "/": ["index.html", "text/html"],
        "/app.js": ["app.js", "text/javascript"],
        "/styles.css": ["styles.css", "text/css"],
        "/agenda.js": ["agenda.js", "text/javascript"],
        "/health.js": ["health.js", "text/javascript"],
        "/agenda.css": ["agenda.css", "text/css"],
        "/reminders.js": ["reminders.js", "text/javascript"],
        "/planning.js": ["planning.js", "text/javascript"],
        "/presentation.js": ["presentation.js", "text/javascript"],
        "/presentation.css": ["presentation.css", "text/css"],
        "/push-sw.js": ["push-sw.js", "text/javascript"],
      };
      const suppliedCookie = request.headers.cookie
        ?.split(";")
        .map((x) => x.trim())
        .find((x) => x.startsWith(cookieName + "="))
        ?.slice(cookieName.length + 1);
      // 本地模式的令牌只由启动终端提供；普通 loopback 请求不能自行领取 Cookie。
      if (!options.remote && !equal(suppliedCookie, key)) {
        if (!equal(url.searchParams.get("token") ?? undefined, accessToken ?? "")) {
          unauthorized(response, request);
          return;
        }
        response.setHeader("Set-Cookie", cookie);
      }
      if (method === "GET" && files[url.pathname]) {
        const [file, mime] = files[url.pathname];
        response.writeHead(200, {
          "Content-Type": `${mime}; charset=utf-8`,
          "Cache-Control": "no-store",
        });
        response.end(await readFile(path.join(options.publicDir, file)));
        return;
      }
      // Allow opening the UI from a link; cross-site API requests remain forbidden.
      if (request.headers["sec-fetch-site"] === "cross-site")
        throw new ChatError("INVALID_ORIGIN", 403);
      if (url.pathname === "/api/auth/config" && method === "GET") {
        json(response, {
          required: Boolean(options.remote),
          signup: options.remote?.signup === true,
        });
        return;
      }
      if (closing) throw new ChatError("SERVICE_CLOSING", 503);
      const signup = url.pathname === "/api/auth/signup";
      if (options.remote && method === "POST" && (signup || url.pathname === "/api/auth/login")) {
        if (origin !== expectedOrigin) throw new ChatError("CSRF_REJECTED", 403);
        if (signup && !options.remote.signup) throw new ChatError("SIGNUP_DISABLED", 403);
        const input = await body(request);
        if (Object.keys(input).some((k) => !["name", "password"].includes(k)))
          throw new ChatError("INVALID_REQUEST");
        const login = await (signup
          ? options.remote.auth.signup(input.name, input.password)
          : options.remote.auth.login(input.name, input.password));
        response.setHeader(
          "Set-Cookie",
          `__Host-silverlife_session=${login.token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=604800`,
        );
        json(response, { ok: true }, signup ? 201 : 200);
        return;
      }
      const remoteSession = options.remote
        ? await options.remote.auth.session(suppliedCookie)
        : null;
      if (options.remote && !remoteSession) throw new ChatError("UNAUTHORIZED", 401);
      const sessionCsrf = remoteSession?.csrf ?? csrf;
      const suppliedCsrf = request.headers["x-silverlife-csrf"] as string | undefined;
      if (
        ((method !== "GET" || (options.remote && suppliedCsrf !== undefined)) &&
          !equal(suppliedCsrf, sessionCsrf)) ||
        (method !== "GET" && origin !== expectedOrigin)
      )
        throw new ChatError("CSRF_REJECTED", 403);
      if (options.remote && url.pathname === "/api/auth/logout" && method === "POST") {
        await body(request);
        await options.remote.auth.logout(suppliedCookie);
        response.setHeader(
          "Set-Cookie",
          "__Host-silverlife_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
        );
        json(response, { ok: true });
        return;
      }

      const app = options.remote ? options.remote.appForUser(remoteSession!.userId) : options.app;
      if (method === "GET" && url.pathname === "/api/bootstrap") {
        json(response, {
          csrf: sessionCsrf,
          demo: options.demo === true,
          ...(remoteSession ? { loginName: remoteSession.loginName } : {}),
          storageAvailable: app.storageAvailable,
          readiness: options.readiness?.() ?? "ready",
          ...(options.startupMessage?.() ? { startupMessage: options.startupMessage() } : {}),
          ...(options.serviceWarnings?.().length
            ? { serviceWarnings: options.serviceWarnings() }
            : {}),
          timeZone: app.currentTimeZone,
        });
        return;
      }
      if (method === "GET" && url.pathname === "/api/maps/status") {
        json(response, { available: Boolean(options.routeMapKey) });
        return;
      }
      const mapResult =
        /^\/api\/sessions\/([A-Za-z0-9_.:-]{1,128})\/results\/([A-Za-z0-9-]{1,128})\/map$/u.exec(
          url.pathname,
        );
      if (method === "GET" && mapResult) {
        // Ownership is checked even when maps are disabled. No general purpose proxy.
        const result = await app.businessResult(mapResult[1]!, mapResult[2]!);
        const index = url.searchParams.get("alternative") ?? "0";
        if (
          result.data.kind !== "route" ||
          !/^[0-2]$/.test(index) ||
          !result.data.alternatives[Number(index)]
        )
          throw new ChatError("INVALID_ROUTE_MAP", 400);
        if (!options.routeMapKey) throw new ChatError("ROUTE_MAP_NOT_CONFIGURED", 503);
        try {
          const image = await fetchRouteMap(
            routeMapUrl(result.data, Number(index), options.routeMapKey),
            options.mapFetch,
          );
          response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
          response.end(image);
        } catch {
          throw new ChatError("ROUTE_MAP_UNAVAILABLE", 502);
        }
        return;
      }
      if (method === "GET" && url.pathname === "/api/reminders/status") {
        json(response, await app.reminderStatus());
        return;
      }
      if (method === "GET" && url.pathname === "/api/notifications") {
        json(
          response,
          await (await app.reminders()).list(url.searchParams.get("cursor") ?? undefined),
        );
        return;
      }
      const notification =
        /^\/api\/notifications\/([A-Za-z0-9_-]{1,128})(?:\/(read|snooze|clicked))?$/.exec(
          url.pathname,
        );
      if (notification) {
        const service = await app.reminders(),
          id = notification[1]!;
        if (method === "GET" && !notification[2]) {
          json(response, await service.get(id));
          return;
        }
        if (method === "POST") {
          const input = await body(request);
          const fields =
            notification[2] === "snooze"
              ? ["minutes", "requestId"]
              : notification[2] === "clicked"
                ? ["deviceId"]
                : [];
          if (Object.keys(input).some((k) => !fields.includes(k)))
            throw new ChatError("INVALID_REQUEST");
          if (notification[2] === "read") {
            json(response, await service.read(id));
            return;
          }
          if (notification[2] === "snooze") {
            json(
              response,
              await service.snooze(id, input.minutes as number, input.requestId as string),
            );
            return;
          }
          if (notification[2] === "clicked") {
            json(response, await service.clicked(id, input.deviceId as string));
            return;
          }
        }
      }
      if (url.pathname === "/api/push/subscriptions" && method === "POST") {
        const input = await body(request);
        if (Object.keys(input).some((k) => !["subscription", "label"].includes(k)))
          throw new ChatError("INVALID_REQUEST");
        if (!(await app.reminderStatus()).pushPublicKey)
          throw new ChatError("PUSH_NOT_CONFIGURED", 503);
        json(
          response,
          await (await app.reminders()).subscribe(input.subscription, input.label as string),
          201,
        );
        return;
      }
      const device = /^\/api\/push\/subscriptions\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
      if (device && method === "DELETE") {
        await body(request);
        json(response, await (await app.reminders()).unsubscribe(device[1]!));
        return;
      }
      if (method === "GET" && url.pathname === "/api/sessions") {
        json(response, await app.listSessions(url.searchParams.get("cursor") ?? undefined));
        return;
      }
      if (method === "POST" && url.pathname === "/api/sessions") {
        const input = await body(request);
        if (
          Object.keys(input).some((k) => !["title", "persistent", "consent"].includes(k)) ||
          (input.title !== undefined && typeof input.title !== "string") ||
          (input.persistent !== undefined && typeof input.persistent !== "boolean") ||
          (input.consent !== undefined && typeof input.consent !== "boolean") ||
          (input.consent === true && input.persistent !== true)
        )
          throw new ChatError("INVALID_REQUEST");
        json(response, await app.createSession(input), 201);
        return;
      }
      const imagePath =
        /^\/api\/sessions\/([A-Za-z0-9_.:-]{1,128})\/images\/([a-f0-9-]{36})$/u.exec(url.pathname);
      if (method === "GET" && imagePath) {
        const stored = await app.image(imagePath[1]!, imagePath[2]!);
        response.writeHead(200, {
          "Content-Type": stored.image.mimeType,
          "Cache-Control": "no-store",
          "Content-Length": stored.data.length,
          "Content-Disposition": "inline",
        });
        response.end(stored.data);
        return;
      }
      const session =
        /^\/api\/sessions\/([A-Za-z0-9_.:-]{1,128})(?:\/(messages|chat|cancel|approvals|results))?$/.exec(
          url.pathname,
        );
      if (session) {
        const [, id, action] = session;
        if (method === "GET" && action === "results") {
          json(response, await app.businessResults(id!));
          return;
        }
        if (method === "GET" && action === "messages") {
          const cursor = url.searchParams.get("beforeSeq");
          json(response, await app.messages(id!, cursor ? Number(cursor) : undefined));
          return;
        }
        if (method === "PATCH" && !action) {
          const input = await body(request);
          await app.rename(id!, input.title as string);
          json(response, { ok: true });
          return;
        }
        if (method === "DELETE" && !action) {
          await app.deleteSession(id!);
          json(response, { ok: true });
          return;
        }
        if (method === "POST" && action === "cancel") {
          await body(request);
          await app.cancel(id!);
          json(response, { ok: true });
          return;
        }
        if (method === "POST" && action === "approvals") {
          const input = await body(request);
          if (typeof input.id !== "string" || typeof input.approved !== "boolean")
            throw new ChatError("INVALID_APPROVAL");
          app.approve(id!, input.id, input.approved);
          json(response, { ok: true });
          return;
        }
        if (method === "POST" && action === "chat") {
          const input = await body(request, 7 * 1024 * 1024);
          decodeImageUploads(input.images);
          if (
            Object.keys(input).some(
              (k) =>
                ![
                  "input",
                  "images",
                  "requestId",
                  "recallHistory",
                  "workflowMode",
                  "workflowTask",
                  "workflowSelection",
                  "formSubmission",
                ].includes(k),
            ) ||
            (input.workflowMode !== undefined &&
              input.workflowMode !== "pause" &&
              input.workflowMode !== "resume")
          )
            throw new ChatError("INVALID_REQUEST");
          if (input.workflowTask !== undefined) {
            const t = input.workflowTask as Record<string, unknown>;
            if (
              !t ||
              typeof t !== "object" ||
              Array.isArray(t) ||
              Object.keys(t).some((k) => !["runId", "revision"].includes(k)) ||
              typeof t.runId !== "string" ||
              !/^[A-Za-z0-9_.:-]{1,128}$/u.test(t.runId) ||
              !Number.isSafeInteger(t.revision) ||
              Number(t.revision) < 0
            )
              throw new ChatError("INVALID_REQUEST");
          }
          if (
            input.workflowSelection !== undefined &&
            !selectionValidator.Check(input.workflowSelection)
          )
            throw new ChatError("INVALID_REQUEST");
          if (
            input.formSubmission !== undefined &&
            (!formSubmissionValidator.Check(input.formSubmission) ||
              input.workflowSelection !== undefined)
          )
            throw new ChatError("INVALID_REQUEST");
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
          });
          response.flushHeaders();
          const controller = new AbortController();
          const disconnect = () => {
            if (!response.writableEnded) controller.abort();
          };
          response.on("close", disconnect);
          const keepalive = setInterval(() => {
            if (!response.destroyed) response.write(": heartbeat\n\n");
          }, 15_000);
          try {
            await app.chat(
              id!,
              input as unknown as {
                input: string;
                requestId: string;
                images?: import("../agent/images.ts").ImageUpload[];
                recallHistory?: boolean;
                workflowMode?: "pause" | "resume";
                workflowTask?: { runId: string; revision: number };
                workflowSelection?: import("../domains/travel/types.ts").RouteSelection;
                formSubmission?: import("../domains/task-form.ts").FormSubmission;
              },
              (event) => {
                if (!response.destroyed) response.write(`data: ${JSON.stringify(event)}\n\n`);
              },
              controller.signal,
            );
          } catch (error) {
            if (!response.destroyed)
              response.write(
                `data: ${JSON.stringify({ type: "error", code: publicError(error).code })}\n\n`,
              );
          } finally {
            clearInterval(keepalive);
            response.removeListener("close", disconnect);
            response.end();
          }
          return;
        }
      }
      const result =
        /^\/api\/sessions\/([A-Za-z0-9_.:-]{1,128})\/results\/([A-Za-z0-9-]{1,128})(?:\/(save))?$/u.exec(
          url.pathname,
        );
      if (result) {
        if (method === "GET" && !result[3]) {
          json(response, await app.businessResult(result[1]!, result[2]!));
          return;
        }
        if (method === "POST" && result[3] === "save") {
          const data = await body(request);
          if (
            Object.keys(data).some(
              (k) =>
                ![
                  "target",
                  "requestId",
                  "dateExpression",
                  "time",
                  "alternative",
                  "reminderMinutesBefore",
                ].includes(k),
            )
          )
            throw new ChatError("INVALID_REQUEST");
          json(
            response,
            await app.saveBusinessResult(
              result[1]!,
              result[2]!,
              data as unknown as Parameters<ChatApplication["saveBusinessResult"]>[2],
            ),
          );
          return;
        }
      }
      const task =
        /^\/api\/sessions\/([A-Za-z0-9_.:-]{1,128})\/tasks\/([A-Za-z0-9-]{1,128})$/u.exec(
          url.pathname,
        );
      if (task && method === "POST") {
        const data = await body(request);
        if (
          Object.keys(data).some((k) => !["revision", "action"].includes(k)) ||
          !Number.isSafeInteger(data.revision) ||
          Number(data.revision) < 0 ||
          (data.action !== "pause" && data.action !== "cancel")
        )
          throw new ChatError("INVALID_REQUEST");
        json(
          response,
          await app.taskControl(task[1]!, task[2]!, Number(data.revision), data.action),
        );
        return;
      }
      if (url.pathname === "/api/calendar" && method === "GET") {
        json(
          response,
          await app.calendar(
            url.searchParams.get("from") ?? "",
            url.searchParams.get("to") ?? "",
            url.searchParams.get("cursor") ?? undefined,
          ),
        );
        return;
      }
      if (
        (url.pathname === "/api/health/records" || url.pathname === "/api/health/trend") &&
        method === "GET"
      ) {
        if (
          [...url.searchParams.keys()].some((k) => !["metric", "from", "to", "cursor"].includes(k))
        )
          throw new ChatError("INVALID_REQUEST");
        json(
          response,
          await app.healthRecords(
            {
              ...(url.searchParams.has("metric")
                ? {
                    metric: url.searchParams.get(
                      "metric",
                    ) as import("../domains/health/types.ts").HealthMetric,
                  }
                : {}),
              from: url.searchParams.get("from") ?? "",
              to: url.searchParams.get("to") ?? "",
              ...(url.searchParams.has("cursor")
                ? { cursor: url.searchParams.get("cursor")! }
                : {}),
            },
            url.pathname.endsWith("trend"),
          ),
        );
        return;
      }
      const resource =
        /^\/api\/(calendar\/events|notes|health\/records|preferences)\/([A-Za-z0-9_-]{1,128})$/.exec(
          url.pathname,
        );
      if (resource && method === "GET") {
        json(
          response,
          await app.agendaResource(
            resource[1] === "notes"
              ? "note"
              : resource[1] === "health/records"
                ? "health"
                : resource[1] === "preferences"
                  ? "preference"
                  : "event",
            resource[2]!,
            url.searchParams.get("occurrenceDate") ?? undefined,
          ),
        );
        return;
      }
      if (url.pathname === "/api/notes" && method === "GET") {
        json(
          response,
          await app.notes(
            url.searchParams.get("query") ?? undefined,
            url.searchParams.get("cursor") ?? undefined,
          ),
        );
        return;
      }
      if (url.pathname === "/api/actions") {
        if (method === "GET") {
          json(response, await app.agendaActions(url.searchParams.get("sessionId") ?? ""));
          return;
        }
        if (method === "POST") {
          const input = await body(request);
          if (
            Object.keys(input).some(
              (k) => !["sessionId", "toolName", "args", "requestId"].includes(k),
            ) ||
            typeof input.sessionId !== "string" ||
            typeof input.toolName !== "string" ||
            typeof input.requestId !== "string" ||
            !input.args ||
            typeof input.args !== "object" ||
            Array.isArray(input.args)
          )
            throw new ChatError("INVALID_REQUEST");
          json(
            response,
            await app.proposeAgendaAction(
              input.sessionId,
              input.toolName,
              input.args as Record<string, unknown>,
              input.requestId,
            ),
            201,
          );
          return;
        }
      }
      const action = /^\/api\/actions\/([A-Za-z0-9_-]{1,128})(?:\/(confirm|cancel))?$/.exec(
        url.pathname,
      );
      if (action) {
        const [, id, operation] = action;
        if (method === "GET" && !operation) {
          json(response, await app.agendaAction(id!));
          return;
        }
        if ((method === "PATCH" && !operation) || (method === "POST" && operation)) {
          const input = await body(request);
          if (
            !Number.isSafeInteger(input.expectedVersion) ||
            Number(input.expectedVersion) < 1 ||
            Object.keys(input).some(
              (k) => !["expectedVersion", ...(method === "PATCH" ? ["changes"] : [])].includes(k),
            )
          )
            throw new ChatError("INVALID_REQUEST");
          if (method === "PATCH") {
            if (!input.changes || typeof input.changes !== "object" || Array.isArray(input.changes))
              throw new ChatError("INVALID_REQUEST");
            json(
              response,
              await app.editAgendaAction(
                id!,
                input.expectedVersion as number,
                input.changes as Record<string, unknown>,
              ),
            );
          } else
            json(
              response,
              operation === "confirm"
                ? await app.confirmAgendaAction(id!, input.expectedVersion as number)
                : await app.cancelAgendaAction(id!, input.expectedVersion as number),
            );
          return;
        }
      }
      if (url.pathname === "/api/profiles") {
        if (method === "GET") {
          json(response, await app.profiles(url.searchParams.get("cursor") ?? undefined));
          return;
        }
        if (method === "POST") {
          const input = await body(request);
          if (
            input.confirmed !== true ||
            Object.keys(input).some(
              (k) =>
                !["category", "key", "text", "expectedVersion", "confirmed", "expiresAt"].includes(
                  k,
                ),
            )
          )
            throw new ChatError("PROFILE_CONFIRMATION_REQUIRED");
          json(response, await app.saveProfile(input as unknown as PutProfileFact));
          return;
        }
        if (method === "DELETE") {
          const input = await body(request);
          if (input.confirmed !== true) throw new ChatError("PROFILE_CONFIRMATION_REQUIRED");
          await app.forgetProfile(
            input as unknown as ProfileFactKey,
            input.expectedVersion as number,
          );
          json(response, { ok: true });
          return;
        }
      }
      if (method === "GET" && url.pathname === "/api/export") {
        response.setHeader("Content-Disposition", 'attachment; filename="silverlife-memory.json"');
        json(response, await app.exportData());
        return;
      }
      throw new ChatError("NOT_FOUND", 404);
    } catch (error) {
      const safe = publicError(error);
      if (!response.headersSent) json(response, { error: safe.code }, safe.status);
      else response.end();
    }
  }
  return {
    server,
    /** 本地模式的首次访问路径；其中的 token 等价于本次进程的访问凭据。 */
    accessPath: options.remote ? "/" : `/?token=${accessToken}`,
    async listen(port = 3210) {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("INVALID_LISTEN_ADDRESS");
      return `http://127.0.0.1:${address.port}`;
    },
    async close() {
      closing = true;
      const stopped = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (options.remote) await options.remote.close();
      else await options.app.close();
      server.closeAllConnections();
      await stopped;
    },
  };
}

function publicError(error: unknown): { code: string; status: number } {
  if (error instanceof ImageInputError)
    return { code: error.code, status: error.code === "IMAGE_TOO_LARGE" ? 413 : 400 };
  if (error instanceof AgendaError) return { code: error.code, status: error.status };
  if (error instanceof ChatError) return error;
  const code = error instanceof Error ? error.message : "";
  const safe = [
    "SESSION_NOT_FOUND_OR_FORBIDDEN",
    "PROFILE_VERSION_CONFLICT",
    "SESSION_HAS_PENDING_TURN",
    "SESSION_HAS_PENDING_TURNS",
    "SESSION_HAS_PENDING_WORKFLOW",
    "TURN_LEASE_LOST",
    "REQUEST_ID_REUSED_WITH_DIFFERENT_INPUT",
    "MEMORY_EXPORT_TOO_LARGE",
    "ACCOUNT_NOT_FOUND",
    "INVALID_PROFILE_TEXT",
    "INVALID_PROFILE_VERSION",
    "BUSINESS_RESULT_NOT_FOUND",
    "BUSINESS_SAVE_UNSUPPORTED",
    "BUSINESS_SAVE_TOO_LARGE",
    "IMAGE_ID_CONFLICT",
  ];
  return {
    code: safe.includes(code) ? code : "REQUEST_FAILED",
    status: code === "SESSION_NOT_FOUND_OR_FORBIDDEN" ? 404 : 409,
  };
}
