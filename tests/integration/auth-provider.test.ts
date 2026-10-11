import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthDatabasePool, createDatabasePool, provisionIdentity, setIdentityStatus } from "@bm/database";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const pool = createDatabasePool(databaseUrl);
const origin = "http://127.0.0.1:3000";
let handler: (request: Request) => Promise<Response>;
let capturedOtp: (email: string) => { readonly otp: string } | undefined;
let closeAuthPool: () => Promise<void>;
let createProcessHandler: () => (request: Request) => Promise<Response>;
const processPools: ReturnType<typeof createAuthDatabasePool>[] = [];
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
  handler = authModule.businessAuthHandler;
  createProcessHandler = () => {
    const database = createAuthDatabasePool(databaseUrl);
    processPools.push(database);
    return authModule.createBusinessAuthRequestHandler(authModule.createBusinessAuth(database), database);
  };
  capturedOtp = otpModule.readCapturedOtp;
  closeAuthPool = () => authModule.authPool().end();
}, 60_000);

afterAll(async () => {
  if (closeAuthPool !== undefined) await closeAuthPool();
  await Promise.all(processPools.map((database) => database.end()));
  await pool.end();
});

async function user(label: string) {
  const email = `${label}-${randomUUID()}@example.invalid`;
  const id = await provisionIdentity(pool, { email, name: `Synthetic ${label}`, emailVerified: true });
  return { id, email };
}

function requestThrough(
  selectedHandler: typeof handler, path: string, body?: unknown, cookie?: string, requestedIp?: string
): Promise<Response> {
  const email = body !== undefined && typeof body === "object" && body !== null && "email" in body && typeof body.email === "string"
    ? body.email : path;
  let clientIp = requestedIp ?? clientIps.get(email);
  if (clientIp === undefined) {
    clientIp = `192.0.2.${nextClientIp++}`;
    if (requestedIp === undefined) clientIps.set(email, clientIp);
  }
  return selectedHandler(new Request(`${origin}/api/auth${path}`, {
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

function request(path: string, body?: unknown, cookie?: string): Promise<Response> {
  return requestThrough(handler, path, body, cookie);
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

  it("atomically consumes one OTP under concurrent verification", async () => {
    const account = await user("otp-concurrent");
    const otp = await send(account.email);
    const responses = await Promise.all([signIn(account.email, otp), signIn(account.email, otp)]);
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status >= 400)).toHaveLength(1);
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
    const verificationProcesses = [handler, createProcessHandler(), createProcessHandler()];
    for (const [index, wrong] of ["000000", "000001", "000002"].entries()) {
      expect((await requestThrough(verificationProcesses[index] ?? handler, "/sign-in/email-otp", {
        email: attempts.email, otp: wrong === correct ? "999999" : wrong
      }, undefined, `198.51.100.${index + 40}`)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await requestThrough(createProcessHandler(), "/sign-in/email-otp", {
      email: attempts.email, otp: correct
    }, undefined, "203.0.113.44")).status).toBeGreaterThanOrEqual(400);
    const principalRecords = await pool.query<{ key: string; count: number }>(
      "SELECT key, count FROM bm_auth.rate_limits WHERE key = $1",
      [`otp-principal:verify:user:${attempts.id}`]
    );
    expect(principalRecords.rows).toEqual([{ key: `otp-principal:verify:user:${attempts.id}`, count: 3 }]);
    expect(JSON.stringify(principalRecords.rows)).not.toContain(attempts.email);
    expect(JSON.stringify(principalRecords.rows)).not.toContain(correct);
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

  it("enforces normalized principal quotas across rotating IPs, processes, restarts, expiry, and concurrency", async () => {
    const account = await user("distributed-rate");
    const processes = [handler, createProcessHandler(), createProcessHandler(), createProcessHandler()];
    const variants = [
      account.email,
      account.email.toUpperCase(),
      account.email.replace("@example.invalid", "@EXAMPLE.INVALID"),
      account.email.replace(/^./u, (value) => value.toUpperCase())
    ];
    const rotatedIps = ["192.0.2.11", "192.0.2.12", "198.51.100.13", "203.0.113.14"];
    const statuses: number[] = [];
    for (const [index, variant] of variants.entries()) {
      statuses.push((await requestThrough(processes[index] ?? handler,
        "/email-otp/send-verification-otp", { email: variant, type: "sign-in" }, undefined,
        rotatedIps[index] ?? "192.0.2.200")).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
    const untrustedIpKeys = rotatedIps.map((ip) => `${ip}|/email-otp/send-verification-otp`);
    expect((await pool.query<{ key: string }>(
      "SELECT key FROM bm_auth.rate_limits WHERE key = ANY($1::text[])", [untrustedIpKeys]
    )).rows).toEqual([]);
    expect((await requestThrough(createProcessHandler(), "/email-otp/send-verification-otp", {
      email: (await user("independent-rate")).email, type: "sign-in"
    }, undefined, "203.0.113.14")).status).toBe(200);
    expect((await requestThrough(createProcessHandler(), "/email-otp/send-verification-otp", {
      email: account.email, type: "sign-in"
    }, undefined, "192.0.2.99")).status).toBe(429);

    const records = await pool.query<{ key: string; count: number }>(
      "SELECT key, count FROM bm_auth.rate_limits WHERE key = $1",
      [`otp-principal:send:user:${account.id}`]
    );
    expect(records.rows).toEqual([{ key: `otp-principal:send:user:${account.id}`, count: 3 }]);
    expect(JSON.stringify(records.rows)).not.toContain(account.email);
    expect(JSON.stringify(records.rows)).not.toContain(capturedOtp(account.email)?.otp);
    await pool.query(
      "UPDATE bm_auth.rate_limits SET last_request = $2 WHERE key = $1",
      [`otp-principal:send:user:${account.id}`, Date.now() - 61_000]
    );
    expect((await requestThrough(createProcessHandler(), "/email-otp/send-verification-otp", {
      email: account.email, type: "sign-in"
    }, undefined, "198.51.100.200")).status).toBe(200);

    const concurrent = await user("concurrent-principal-rate");
    const concurrentStatuses = await Promise.all(Array.from({ length: 8 }, async (_unused, index) =>
      (await requestThrough(processes[index % processes.length] ?? handler,
        "/email-otp/send-verification-otp", { email: concurrent.email, type: "sign-in" }, undefined,
        `198.51.100.${index + 20}`)).status
    ));
    expect(concurrentStatuses.filter((status) => status === 200)).toHaveLength(3);
    expect(concurrentStatuses.filter((status) => status === 429)).toHaveLength(5);
  });

  it("enforces the absolute session boundary and permits recovery login", async () => {
    const account = await user("absolute-session");
    const loggedIn = await signIn(account.email, await send(account.email));
    const cookie = loggedIn.headers.get("set-cookie")?.split(";", 1)[0];
    expect(cookie).toBeDefined();
    const session = await pool.query<{ id: string; authenticated_at: Date; expires_at: Date }>(
      "SELECT id, authenticated_at, expires_at FROM bm_auth.sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
      [account.id]
    );
    const row = session.rows[0];
    expect(row).toBeDefined();
    if (row === undefined || cookie === undefined) throw new Error("Session fixture was not created.");
    expect(row.expires_at.getTime() - row.authenticated_at.getTime()).toBeLessThanOrEqual(12 * 60 * 60 * 1000);
    await pool.query("UPDATE bm_auth.sessions SET expires_at = authenticated_at + interval '24 hours' WHERE id = $1", [row.id]);
    const capped = await pool.query<{ capped: boolean }>(
      "SELECT expires_at = authenticated_at + interval '12 hours' AS capped FROM bm_auth.sessions WHERE id = $1",
      [row.id]
    );
    expect(capped.rows[0]?.capped).toBe(true);
    await expect(pool.query(
      "UPDATE bm_auth.sessions SET authenticated_at = authenticated_at + interval '1 second' WHERE id = $1", [row.id]
    )).rejects.toThrow("immutable");
    await pool.query("UPDATE bm_auth.sessions SET expires_at = transaction_timestamp() + interval '30 seconds' WHERE id = $1", [row.id]);
    expect(await (await request("/get-session", undefined, cookie)).json()).not.toBeNull();
    // PostgreSQL retains microseconds while the auth adapter projects JavaScript
    // milliseconds. Put the synthetic session unambiguously beyond the boundary
    // instead of racing two clocks inside the same projected millisecond.
    await pool.query("UPDATE bm_auth.sessions SET expires_at = transaction_timestamp() - interval '1 millisecond' WHERE id = $1", [row.id]);
    expect(await (await request("/get-session", undefined, cookie)).json()).toBeNull();
    const recovered = await signIn(account.email, await send(account.email));
    expect(recovered.status, await recovered.clone().text()).toBe(200);
  });

  it("projects passkey list and mutation responses to display metadata only", async () => {
    const account = await user("passkey-list");
    const loggedIn = await signIn(account.email, await send(account.email));
    const cookie = loggedIn.headers.get("set-cookie")?.split(";", 1)[0];
    expect(cookie).toBeDefined();
    const passkeyId = randomUUID();
    await pool.query(
      `INSERT INTO bm_auth.passkeys
       (id, user_id, name, public_key, credential_id, device_type, backed_up, transports, aaguid)
       VALUES ($1, $2, 'Security key', 'sensitive-public-key', $3, 'singleDevice', false, 'internal', $4)`,
      [passkeyId, account.id, `credential-${randomUUID()}`, randomUUID()]
    );
    const route = await import("../../apps/web/app/api/auth/[...all]/route");
    const response = await route.GET(new Request(`${origin}/api/auth/passkey/list-user-passkeys`, {
      headers: { origin, cookie: cookie ?? "", "x-forwarded-for": "192.0.2.240" }
    }));
    expect(response.status, await response.clone().text()).toBe(200);
    const payload = await response.json() as Record<string, unknown>[];
    expect(payload).toHaveLength(1);
    expect(Object.keys(payload[0] ?? {}).sort()).toEqual(["createdAt", "id", "name"]);
    expect(payload[0]).toMatchObject({ id: passkeyId, name: "Security key" });
    expect(JSON.stringify(payload)).not.toMatch(/publicKey|credentialID|userId|counter|backedUp|aaguid|transports/u);

    const updated = await route.POST(new Request(`${origin}/api/auth/passkey/update-passkey`, {
      method: "POST",
      headers: {
        origin, cookie: cookie ?? "", "content-type": "application/json",
        "x-forwarded-for": "198.51.100.241"
      },
      body: JSON.stringify({ id: passkeyId, name: "Renamed key" })
    }));
    expect(updated.status, await updated.clone().text()).toBe(200);
    const updatePayload = await updated.json() as { passkey: Record<string, unknown> };
    expect(Object.keys(updatePayload.passkey).sort()).toEqual(["createdAt", "id", "name"]);
    expect(updatePayload.passkey).toMatchObject({ id: passkeyId, name: "Renamed key" });
    expect(JSON.stringify(updatePayload)).not.toMatch(/publicKey|credentialID|userId|counter|backedUp|aaguid|transports/u);

    const deleted = await route.POST(new Request(`${origin}/api/auth/passkey/delete-passkey`, {
      method: "POST",
      headers: { origin, cookie: cookie ?? "", "content-type": "application/json" },
      body: JSON.stringify({ id: passkeyId })
    }));
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(await deleted.json()).toEqual({ status: true });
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

    const suspended = await user("suspended");
    const suspendedLogin = await signIn(suspended.email, await send(suspended.email));
    const suspendedCookie = suspendedLogin.headers.get("set-cookie")?.split(";", 1)[0];
    expect(suspendedCookie).toBeDefined();
    await setIdentityStatus(pool, suspended.id, suspended.id, "suspended");
    expect(await (await request("/get-session", undefined, suspendedCookie)).json()).toBeNull();
  });
});
