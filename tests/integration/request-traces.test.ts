import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, createProblemReport, lookupRequestTraces, readPlatformHealth, recentProblemReports, recordRequestTrace } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// FX-02 / OP-04 (migration 234): attempt traces resolve by reference or by command key; only a platform operator can
// read them; a problem report takes its business scope from the session, never from the caller.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
let tenantA: Awaited<ReturnType<typeof createPosMigrationTenant>>, tenantB: Awaited<ReturnType<typeof createPosMigrationTenant>>;
let operatorSession = "";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

beforeAll(async () => {
  tenantA = await createPosMigrationTenant(pool, `Traces A ${randomUUID().slice(0, 6)}`);
  tenantB = await createPosMigrationTenant(pool, `Traces B ${randomUUID().slice(0, 6)}`);
  const operator = randomUUID();
  await inspect.query("INSERT INTO bm_auth.users (id, name, email, email_verified) VALUES ($1, 'Synthetic operator', $2, true)", [operator, `op-${operator}@example.invalid`]);
  await inspect.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [operator]);
  operatorSession = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at) VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp())`,
    [operatorSession, operator, randomUUID().replaceAll("-", "")]);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

const trace = (requestId: string, key: string | null, status = 201) => ({ requestId, method: "POST", route: "/api/v1/locations/:id/operations/payouts", status, durationMs: 42,
  outcome: "completed" as const, release: null, idempotencyKeySha256: key === null ? null : sha(key) });

describe("request traces", () => {
  it("records through the runtime role and resolves every attempt of one command by its key", async () => {
    const key = `payout-${randomUUID()}`, first = randomUUID(), retry = randomUUID();
    await recordRequestTrace(pool, { ...trace(first, key, 0), outcome: "aborted" });
    await recordRequestTrace(pool, trace(retry, key, 201));
    const byKey = await lookupRequestTraces(pool, { sessionId: operatorSession, requestId: null, idempotencyKeySha256: sha(key) });
    expect(byKey.items.map((item) => [item.request_id, item.status, item.outcome])).toEqual([[first, 0, "aborted"], [retry, 201, "completed"]]);
    const byReference = await lookupRequestTraces(pool, { sessionId: operatorSession, requestId: retry, idempotencyKeySha256: null });
    expect(byReference.items).toHaveLength(1);
    expect(Object.keys(byReference.items[0] ?? {}).sort()).toEqual(["duration_ms", "idempotency_key_sha256", "method", "outcome", "recorded_at", "release", "request_id", "route", "status"]);
  });
  it("refuses a route with a query string or an outside path at the database", async () => {
    await expect(recordRequestTrace(pool, { ...trace(randomUUID(), null), route: "/api/v1/pay?amount=5" })).rejects.toThrow();
    await expect(recordRequestTrace(pool, { ...trace(randomUUID(), null), route: "/sign-in" })).rejects.toThrow();
  });
  it("is not readable by a business owner or directly by the runtime role", async () => {
    await expect(lookupRequestTraces(pool, { sessionId: tenantA.owner.sessionId, requestId: randomUUID(), idempotencyKeySha256: null })).rejects.toMatchObject({ code: "BM404" });
    await expect(pool.query("SELECT count(*) FROM bm.request_traces")).rejects.toMatchObject({ code: "42501" });
    await expect(pool.query("SELECT count(*) FROM bm.problem_reports")).rejects.toMatchObject({ code: "42501" });
  });
});

describe("problem reports", () => {
  it("records the session's business and an owned location, never a location of another business", async () => {
    const reference = randomUUID();
    const own = await createProblemReport(pool, { sessionId: tenantA.owner.sessionId, locationId: tenantA.locations[0], requestIds: [reference], idempotencyKeySha256: sha("k"),
      route: "/api/v1/locations/:id/operations/payouts", observedStatus: 0, appVersion: "unknown", description: "Save spun and then failed" });
    const foreign = await createProblemReport(pool, { sessionId: tenantA.owner.sessionId, locationId: tenantB.locations[0], requestIds: [], idempotencyKeySha256: null,
      route: null, observedStatus: null, appVersion: null, description: "Tried another place" });
    const recent = await recentProblemReports(pool, { sessionId: operatorSession, limit: 50 });
    const mine = recent.items.find((item) => item.id === own.id), other = recent.items.find((item) => item.id === foreign.id);
    expect(mine).toMatchObject({ tenant_id: tenantA.tenantId, location_id: tenantA.locations[0], request_ids: [reference], observed_status: 0 });
    expect(other).toMatchObject({ tenant_id: tenantA.tenantId, location_id: null });
    await expect(recentProblemReports(pool, { sessionId: tenantB.owner.sessionId, limit: 5 })).rejects.toMatchObject({ code: "BM404" });
  });
  it("needs a real session and a short description", async () => {
    await expect(createProblemReport(pool, { sessionId: randomUUID(), locationId: null, requestIds: [], idempotencyKeySha256: null, route: null, observedStatus: null, appVersion: null, description: "Hello there" }))
      .rejects.toMatchObject({ code: "BM401" });
    await expect(createProblemReport(pool, { sessionId: tenantB.owner.sessionId, locationId: null, requestIds: [], idempotencyKeySha256: null, route: null, observedStatus: null, appVersion: null, description: "x" }))
      .rejects.toThrow();
  });
});

// OP-04 (migration 239): job and delivery state for the platform operator only; technical counts and ages.
describe("platform health", () => {
  it("answers the operator with counts and ages only, and refuses a business owner", async () => {
    const health = await readPlatformHealth(pool, operatorSession);
    expect(Object.keys(health).sort()).toEqual(["database", "evaluated_at", "jobs", "outbox"]);
    expect(Object.keys(health.jobs).sort()).toEqual(["oldest_waiting_seconds", "running", "stale_leases", "unresolved", "waiting"]);
    expect(typeof health.jobs.unresolved).toBe("object");
    await expect(readPlatformHealth(pool, tenantA.owner.sessionId)).rejects.toMatchObject({ code: "BM404" });
  });
});
