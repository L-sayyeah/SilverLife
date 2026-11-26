import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { PoolClient } from "pg";
import type { PgMemoryDatabase } from "../memory/persistence/database.ts";
import { AgendaError } from "../domains/agenda/types.ts";

const derive = promisify(scrypt);
const validLogin = /^[a-z0-9][a-z0-9_.-]{2,63}$/u;
const validHash = /^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/u;

function accountName(name: string, legacyName?: string) {
  const login = name.trim().toLowerCase();
  if (!validLogin.test(login)) throw new AgendaError("INVALID_WEB_LOGIN_NAME", 400);
  if (login === legacyName?.trim().toLowerCase())
    throw new AgendaError("WEB_LOGIN_NAME_RESERVED", 409);
  return login;
}

async function createAccount(tx: PoolClient, login: string, hash: string) {
  const id = `web_${randomUUID()}`;
  await tx.query("INSERT INTO users(id) VALUES($1)", [id]);
  const account = await tx.query(
    "INSERT INTO web_accounts(user_id,login_name,password_hash) VALUES($1,$2,$3) ON CONFLICT(login_name) DO NOTHING",
    [id, login, hash],
  );
  if (!account.rowCount) throw new AgendaError("WEB_ACCOUNT_EXISTS", 409);
  return id;
}

export async function provisionWebAccount(
  db: PgMemoryDatabase,
  name: string,
  password: string,
  reset: boolean,
  legacyName?: string,
) {
  const login = accountName(name, legacyName);
  const hash = await passwordHash(password);
  await db.transaction(async (tx) => {
    if (reset) {
      const account = await tx.query<{ user_id: string }>(
        "UPDATE web_accounts SET password_hash=$2 WHERE login_name=$1 RETURNING user_id",
        [login, hash],
      );
      if (!account.rows[0]) throw new Error("WEB_ACCOUNT_NOT_FOUND");
      await tx.query("DELETE FROM web_auth_sessions WHERE user_id=$1", [account.rows[0].user_id]);
      await tx.query("DELETE FROM web_login_attempts WHERE user_id=$1", [account.rows[0].user_id]);
    } else await createAccount(tx, login, hash);
  });
}
export async function passwordHash(password: string) {
  if (password.length < 12 || password.length > 256)
    throw new AgendaError("PASSWORD_REQUIRES_12_TO_256_CHARACTERS", 400);
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${((await derive(password, salt, 64)) as Buffer).toString("hex")}`;
}
export function remoteWebConfig(env: NodeJS.ProcessEnv = process.env) {
  const origin = env.WEB_PUBLIC_ORIGIN?.trim();
  if (!origin) return;
  const parsed = new URL(origin),
    hash = env.WEB_AUTH_PASSWORD_HASH?.trim(),
    login = env.WEB_LOGIN_NAME?.trim() || "silverlife";
  if (
    parsed.origin !== origin ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (hash && !validHash.test(hash)) ||
    login.length > 80
  )
    throw new Error("INVALID_REMOTE_WEB_CONFIGURATION");
  return { origin, hash, login, signup: env.WEB_ALLOW_SIGNUP === "1" };
}
export class WebAuth {
  private activeLogins = 0;
  private activeSignups = 0;

  constructor(
    readonly database: () => Promise<PgMemoryDatabase>,
    private readonly legacy?: { owner: string; hash: string; login: string },
  ) {}

  private tokenHash(token: string, legacyHash?: string) {
    const hash = createHash("sha256");
    if (legacyHash) hash.update(legacyHash).update(":");
    return hash.update(token).digest("hex");
  }

  private async issueSession(tx: PoolClient, owner: string, legacyHash?: string) {
    const token = randomBytes(32).toString("hex");
    const csrf = randomBytes(32).toString("hex");
    await tx.query(
      "INSERT INTO web_auth_sessions(token_hash,user_id,csrf,expires_at) VALUES($1,$2,$3,now()+interval '7 days')",
      [this.tokenHash(token, legacyHash), owner, csrf],
    );
    return { token, csrf };
  }

  async signup(name: unknown, password: unknown) {
    if (typeof name !== "string" || name.length > 80)
      throw new AgendaError("INVALID_WEB_LOGIN_NAME", 400);
    const login = accountName(name, this.legacy?.login);
    if (typeof password !== "string" || password.length < 12 || password.length > 256)
      throw new AgendaError("PASSWORD_REQUIRES_12_TO_256_CHARACTERS", 400);
    if (this.activeSignups >= 2) throw new AgendaError("SIGNUP_RATE_LIMITED", 429);
    this.activeSignups++;
    try {
      const db = await this.database();
      const permit = await db.query(`
        INSERT INTO web_signup_attempts AS rate(singleton,window_start,attempts)
        VALUES(true,now(),1)
        ON CONFLICT(singleton) DO UPDATE
        SET window_start = CASE WHEN rate.window_start <= now() - interval '15 minutes' THEN now() ELSE rate.window_start END,
            attempts = CASE WHEN rate.window_start <= now() - interval '15 minutes' THEN 1 ELSE rate.attempts + 1 END
        WHERE rate.window_start <= now() - interval '15 minutes' OR rate.attempts < 20
      `);
      if (!permit.rowCount) throw new AgendaError("SIGNUP_RATE_LIMITED", 429);
      const hash = await passwordHash(password);
      return await db.transaction(async (tx) => {
        const owner = await createAccount(tx, login, hash);
        return this.issueSession(tx, owner);
      });
    } finally {
      this.activeSignups--;
    }
  }

  async login(name: unknown, password: unknown) {
    if (
      typeof name !== "string" ||
      name.length > 80 ||
      typeof password !== "string" ||
      password.length > 256
    )
      throw new AgendaError("LOGIN_FAILED", 401);
    if (this.activeLogins >= 4) throw new AgendaError("LOGIN_RATE_LIMITED", 429);
    this.activeLogins++;
    try {
      return await this.authenticate(name, password);
    } finally {
      this.activeLogins--;
    }
  }

  private async authenticate(name: string, password: string) {
    const db = await this.database();
    const outcome = await db.transaction(async (tx) => {
      const legacy = name === this.legacy?.login ? this.legacy : undefined;
      const account = legacy
        ? { user_id: legacy.owner, password_hash: legacy.hash }
        : (
            await tx.query<{ user_id: string; password_hash: string }>(
              "SELECT user_id,password_hash FROM web_accounts WHERE login_name=$1 FOR UPDATE",
              [name.trim().toLowerCase()],
            )
          ).rows[0];
      if (!account) {
        await derive(password, "0".repeat(32), 64);
        return { error: "LOGIN_FAILED" };
      }
      const { user_id: owner, password_hash: passwordHash } = account;
      await tx.query(
        "INSERT INTO web_login_attempts(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",
        [owner],
      );
      const r = await tx.query("SELECT * FROM web_login_attempts WHERE user_id=$1 FOR UPDATE", [
          owner,
        ]),
        a = r.rows[0]!,
        now = new Date();
      if (a.locked_until && a.locked_until > now) return { error: "LOGIN_RATE_LIMITED" };
      const [, salt, expected] = passwordHash.split(":");
      const value = (await derive(password, salt!, 64)) as Buffer;
      if (!timingSafeEqual(value, Buffer.from(expected!, "hex"))) {
        const attempts = now.getTime() - a.window_start.getTime() > 900_000 ? 1 : a.attempts + 1;
        await tx.query(
          "UPDATE web_login_attempts SET attempts=$2,window_start=CASE WHEN $2=1 THEN $3 ELSE window_start END,locked_until=$4 WHERE user_id=$1",
          [owner, attempts, now, attempts >= 10 ? new Date(now.getTime() + 900_000) : null],
        );
        return { error: "LOGIN_FAILED" };
      }
      await tx.query(
        "UPDATE web_login_attempts SET attempts=0,locked_until=NULL WHERE user_id=$1",
        [owner],
      );
      await tx.query("DELETE FROM web_auth_sessions WHERE user_id=$1 AND expires_at<=now()", [
        owner,
      ]);
      const count = await tx.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM web_auth_sessions WHERE user_id=$1",
        [owner],
      );
      if (count.rows[0]!.n >= 20)
        await tx.query(
          "DELETE FROM web_auth_sessions WHERE token_hash=(SELECT token_hash FROM web_auth_sessions WHERE user_id=$1 ORDER BY created_at LIMIT 1)",
          [owner],
        );
      return this.issueSession(tx, owner, legacy?.hash);
    });
    if ("error" in outcome)
      throw new AgendaError(outcome.error, outcome.error === "LOGIN_RATE_LIMITED" ? 429 : 401);
    return outcome;
  }
  async session(token: string | undefined) {
    if (!token || !/^[a-f0-9]{64}$/u.test(token)) return null;
    const legacy = this.legacy;
    return (
      (
        await (
          await this.database()
        ).query<{ csrf: string; userId: string; loginName: string }>(
          `SELECT s.csrf,s.user_id AS "userId",COALESCE(a.login_name,$4) AS "loginName"
           FROM web_auth_sessions s LEFT JOIN web_accounts a ON a.user_id=s.user_id
           WHERE s.expires_at>now()
           AND ((s.token_hash=$1 AND a.user_id IS NOT NULL)
              OR (s.token_hash=$2 AND s.user_id=$3))`,
          [
            this.tokenHash(token),
            legacy ? this.tokenHash(token, legacy.hash) : null,
            legacy?.owner,
            legacy?.login,
          ],
        )
      ).rows[0] ?? null
    );
  }
  async logout(token: string | undefined) {
    if (token && /^[a-f0-9]{64}$/u.test(token))
      await (
        await this.database()
      ).query(
        "DELETE FROM web_auth_sessions WHERE token_hash=$1 OR (token_hash=$2 AND user_id=$3)",
        [
          this.tokenHash(token),
          this.legacy ? this.tokenHash(token, this.legacy.hash) : null,
          this.legacy?.owner,
        ],
      );
  }
}
