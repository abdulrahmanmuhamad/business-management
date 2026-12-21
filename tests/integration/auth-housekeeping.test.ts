import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner, readNavigationCapabilities, runAuthHousekeeping
} from "@bm/database";

// Security review, 20 Dec 2026 (migration 277): L3 removes expired sign-in rows; L9 guards bm.cash_session by runtime role.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let user = "";

// The sessions_absolute_lifetime_guard trigger caps a session at 12 hours after sign-in, so sign-in is set 6 hours
// before the wanted expiry.
async function session(expires: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp() + $4::interval,'email_otp',statement_timestamp() + $4::interval - interval '6 hours',$5)`,
  [id, user, randomUUID().replaceAll("-", ""), expires, tenant]);
  return id;
}
async function verification(expires: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.verifications (id,identifier,value,expires_at) VALUES ($1,$2,'x',statement_timestamp() + $3::interval)`,
    [id, `housekeeping-${id}`, expires]);
  return id;
}
async function rateLimit(ageMilliseconds: number): Promise<string> {
  const key = `housekeeping:${randomUUID()}`;
  await pool.query("INSERT INTO bm_auth.rate_limits (key,count,last_request) VALUES ($1,1,$2)", [key, Date.now() - ageMilliseconds]);
  return key;
}
const exists = async (sql: string, value: string) => (await admin.query(sql, [value])).rowCount === 1;
const sessionExists = (id: string) => exists("SELECT 1 FROM bm_auth.sessions WHERE id = $1", id);
const verificationExists = (id: string) => exists("SELECT 1 FROM bm_auth.verifications WHERE id = $1", id);
const rateLimitExists = (key: string) => exists("SELECT 1 FROM bm_auth.rate_limits WHERE key = $1", key);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic housekeeping",
    legalEntityName: "Synthetic entity", locationName: "Synthetic housekeeping station", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  user = await provisionIdentity(pool, { email: `housekeeping-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, user);
});
afterAll(async () => { await Promise.all([pool.end(), admin.end(), worker.end()]); });

describe("sign-in housekeeping (L3)", () => {
  it("removes only rows past their grace period; a push subscription row is kept and detached as at sign-out", async () => {
    const old = await session("-8 days"), recent = await session("-1 day"), live = await session("4 hours");
    const subscribed = await session("-9 days");
    const membership = (await admin.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant, user])).rows[0]?.id;
    const subscription = randomUUID();
    await admin.query(`INSERT INTO bm.notification_subscriptions (tenant_id,recipient_id,id,endpoint,p256dh,auth,session_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [tenant, membership, subscription, `https://push.example.test/${subscription}`, "p".repeat(87), "a".repeat(22), subscribed]);
    const oldCode = await verification("-2 days"), freshCode = await verification("5 minutes");
    const staleLimit = await rateLimit(2 * 86_400_000), freshLimit = await rateLimit(1_000);

    let result = await runAuthHousekeeping(worker);
    while (result.more) result = await runAuthHousekeeping(worker);

    expect(await sessionExists(old)).toBe(false);
    expect(await sessionExists(subscribed)).toBe(false);
    expect(await sessionExists(recent)).toBe(true);
    expect(await sessionExists(live)).toBe(true);
    expect(await verificationExists(oldCode)).toBe(false);
    expect(await verificationExists(freshCode)).toBe(true);
    expect(await rateLimitExists(staleLimit)).toBe(false);
    expect(await rateLimitExists(freshLimit)).toBe(true);
    const kept = (await admin.query<{ session_id: string | null; active: boolean }>(
      "SELECT session_id, active FROM bm.notification_subscriptions WHERE tenant_id = $1 AND id = $2", [tenant, subscription])).rows[0];
    // Migration 081: a subscription whose session is gone is detached, the same as after an ordinary sign-out.
    expect(kept).toEqual({ session_id: null, active: false });
  });

  it("works in bounded batches and reports a backlog", async () => {
    for (let index = 0; index < 3; index++) await session("-10 days");
    const first = await runAuthHousekeeping(worker, 2);
    expect(first).toMatchObject({ status: "processed", sessions: 2, more: true });
    let next = await runAuthHousekeeping(worker, 2);
    while (next.more) next = await runAuthHousekeeping(worker, 2);
    expect((await runAuthHousekeeping(worker)).status).toBe("idle");
    await expect(runAuthHousekeeping(worker, 0)).rejects.toThrow(TypeError);
  });

  it("is a worker capability only", async () => {
    await expect(pool.query("SELECT bm.auth_housekeeping(10)")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("cash session runtime-role guard (L9)", () => {
  it("still resolves for the web application role", async () => {
    const live = await session("4 hours");
    const capabilities = await readNavigationCapabilities(pool, live, [location]);
    expect(capabilities.cash_session).toBe(true);
  });

  it("refuses a caller that is not the web application role, even with the function owner's rights", async () => {
    const live = await session("4 hours");
    await expect(admin.query("SELECT * FROM bm.cash_session($1)", [live])).rejects.toMatchObject({ code: "BM404", constraint: "cash_access" });
  });
});
