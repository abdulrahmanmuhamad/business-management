import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDatabasePool, provisionIdentity, setIdentityStatus } from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const pool = createDatabasePool(databaseUrl);
const origin = "http://127.0.0.1:3000";
let handler: (request: Request) => Promise<Response>;
let capturedOtp: (email: string) => { readonly otp: string } | undefined;
let closeAuthPool: () => Promise<void>;
const clientIps = new Map<string, string>();
let nextClientIp = 10;

beforeAll(async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.BM_ENV = "test";
  process.env.BETTER_AUTH_URL = origin;
  process.env.AUTH_RP_ID = "127.0.0.1";
  process.env.AUTH_RP_ORIGIN = origin;
  process.env.AUTH_MAIL_MODE = "capture";
  const authModule = await import("../../apps/web/lib/auth");
  const otpModule = await import("../../apps/web/lib/otp-transport");
  handler = authModule.auth.handler;
  capturedOtp = otpModule.readCapturedOtp;
  closeAuthPool = () => authModule.authPool().end();
}, 60_000);

afterAll(async () => { if (closeAuthPool !== undefined) await closeAuthPool(); await pool.end(); });

async function user(label: string) {
  const email = `${label}-${randomUUID()}@example.invalid`;
  const id = await provisionIdentity(pool, { email, name: `Synthetic ${label}`, emailVerified: true });
  return { id, email };
}

function request(path: string, body?: unknown, cookie?: string): Promise<Response> {
  const email = body !== undefined && typeof body === "object" && body !== null && "email" in body && typeof body.email === "string"
    ? body.email : path;
  let clientIp = clientIps.get(email);
  if (clientIp === undefined) {
    clientIp = `192.0.2.${nextClientIp++}`;
    clientIps.set(email, clientIp);
  }
  return handler(new Request(`${origin}/api/auth${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      origin,
      "x-forwarded-for": clientIp,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie === undefined ? {} : { cookie })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
}

async function send(email: string): Promise<string> {
  const response = await request("/email-otp/send-verification-otp", { email, type: "sign-in" });
  expect(response.status, await response.clone().text()).toBe(200);
  const otp = capturedOtp(email)?.otp;
  expect(otp).toMatch(/^\d{6}$/u);
  if (otp === undefined) throw new Error("Captured OTP was not found.");
  return otp;
}

async function signIn(email: string, otp: string): Promise<Response> {
  return request("/sign-in/email-otp", { email, otp });
}

describe("BM-007 Better Auth email OTP and session security", () => {
  it("uses a captured hashed OTP once and rejects replay", async () => {
    const account = await user("otp-once");
    const otp = await send(account.email);
    const response = await signIn(account.email, otp);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("bm.session_token=");
    expect((await signIn(account.email, otp)).status).toBeGreaterThanOrEqual(400);
    const stored = await pool.query<{ value: string }>(
      "SELECT value FROM bm_auth.verifications WHERE identifier LIKE $1", [`%${account.email}%`]
    );
    expect(stored.rows.every((row) => !row.value.includes(otp))).toBe(true);
  });

  it("rejects expired codes and locks a code after incorrect attempts", async () => {
    const expired = await user("otp-expired");
    const expiredOtp = await send(expired.email);
    await pool.query(
      "UPDATE bm_auth.verifications SET expires_at = transaction_timestamp() - interval '1 second' WHERE identifier LIKE $1",
      [`%${expired.email}%`]
    );
    expect((await signIn(expired.email, expiredOtp)).status).toBeGreaterThanOrEqual(400);

    const attempts = await user("otp-attempts");
    const correct = await send(attempts.email);
    for (const wrong of ["000000", "000001", "000002"]) {
      expect((await signIn(attempts.email, wrong === correct ? "999999" : wrong)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await signIn(attempts.email, correct)).status).toBeGreaterThanOrEqual(400);
  });

  it("rate-limits repeated OTP sends without logging the OTP", async () => {
    const account = await user("otp-rate");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const statuses: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      statuses.push((await request("/email-otp/send-verification-otp", { email: account.email, type: "sign-in" })).status);
    }
    const otp = capturedOtp(account.email)?.otp;
    expect(statuses.slice(0, 3)).toEqual([200, 200, 200]);
    expect(statuses[3]).toBe(429);
    expect([...log.mock.calls, ...error.mock.calls].flat().join(" ")).not.toContain(otp);
    log.mockRestore(); error.mockRestore();
  });

  it("revokes on logout and disabled-account invalidation", async () => {
    const logoutAccount = await user("logout");
    const loggedIn = await signIn(logoutAccount.email, await send(logoutAccount.email));
    const cookie = loggedIn.headers.get("set-cookie")?.split(";", 1)[0];
    expect(cookie).toBeDefined();
    expect((await request("/get-session", undefined, cookie)).status).toBe(200);
    expect((await request("/sign-out", {}, cookie)).status).toBe(200);
    expect(await (await request("/get-session", undefined, cookie)).json()).toBeNull();

    const disabled = await user("disabled");
    const disabledLogin = await signIn(disabled.email, await send(disabled.email));
    const disabledCookie = disabledLogin.headers.get("set-cookie")?.split(";", 1)[0];
    expect(disabledCookie).toBeDefined();
    await setIdentityStatus(pool, disabled.id, disabled.id, "disabled");
    expect(await (await request("/get-session", undefined, disabledCookie)).json()).toBeNull();
  });
});
