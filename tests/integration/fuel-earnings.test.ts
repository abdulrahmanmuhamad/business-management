import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createTenantFoundation, databaseErrorConstraint, provisionIdentity,
  provisionTenantPrimaryOwner, readFuelEarnings, readFuelLedger, saveFuelEarnings, saveFuelLedgerSettings, startMonthClosing
} from "@bm/database";

// Owner, 19 Nov 2026: each station buys and sells its fuel or earns a commission per gallon (migration 168).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), llc = randomUUID(), station = randomUUID();
let owner = "", employee = "", today = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return databaseErrorConstraint(caught) ?? (caught as { code?: string }).code; }
  return undefined;
}
const month = (offset: number) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
const asExecutor = async (sql: string, values: unknown[]) => {
  const c = await inspect.connect();
  try { await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); const r = await c.query(sql, values); await c.query("COMMIT"); return r; }
  finally { c.release(); }
};

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: station, tenantName: "Synthetic fuel model", legalEntityName: "LLC [fuel]",
    locationName: "Park [fuel]", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `fuel-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  const employeeUser = await provisionIdentity(pool, { email: `fuel-employee-${randomUUID()}@example.test`, name: "Eddie", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: employeeUser, role: "employee", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: station, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  employee = await session(employeeUser);
  today = (await readFuelLedger(pool, { sessionId: owner, locationId: station, throughDate: "2026-01-01" })).today;
  // Regular, Premium, Diesel and Mid grade sold without its own tank.
  await saveFuelLedgerSettings(pool, { sessionId: owner, locationId: station, expectedVersion: 0, dieselEnabled: true, midMode: "split", capacities: { regular: 12000, premium: 10000, diesel: 8000, mid: null } });
});

describe("station fuel model", () => {
  it("a station starts as buy and sell; the page lists the grades it sells in pump order and the months a change may start", async () => {
    const page = await readFuelEarnings(pool, owner, station);
    expect(page).toMatchObject({ location_name: "Park [fuel]", can_manage: true, model: "buy_sell", model_since: null, scheduled: [], rates: [] });
    expect(page.products).toEqual(["regular", "mid", "premium", "diesel"]);
    expect(page.month_options).toContain(month(0));
    expect(page.month_options).toContain(month(2));
    expect(page.month_options).toContain(month(-12));
    expect(page.month_options).not.toContain(month(3));
  });

  it("employees cannot open it", async () => {
    expect(await refused(readFuelEarnings(pool, employee, station))).toBe("BM404");
    expect(await refused(saveFuelEarnings(pool, employee, station, { model: "commission", model_starts_on: month(1), rates: [], rates_start_on: null }))).toBe("BM404");
  });

  it("switches to commission from the 1st of a month, with a rate per grade from a start date", async () => {
    const page = await saveFuelEarnings(pool, owner, station, { model: "commission", model_starts_on: month(-2),
      rates: [{ product: "regular", rate_e4: 800 }, { product: "mid", rate_e4: 900 }, { product: "premium", rate_e4: 1000 }, { product: "diesel", rate_e4: 700 }],
      rates_start_on: month(-2) });
    expect(page).toMatchObject({ model: "commission", model_since: month(-2), scheduled: [] });
    expect(page.rates).toHaveLength(4);
    // New rates from a later date: days before it keep the old rate, the history stays.
    const later = await saveFuelEarnings(pool, owner, station, { model: "commission", model_starts_on: null, rates: [{ product: "regular", rate_e4: 850 }], rates_start_on: month(-1) });
    expect(later.rates.filter(rate => rate.product === "regular")).toEqual([
      { product: "regular", starts_on: month(-2), rate_e4: 800 }, { product: "regular", starts_on: month(-1), rate_e4: 850 }]);
    const rates = await inspect.query<{ before: number; after: number; model: string; earlier: string }>(
      `SELECT bm.fuel_commission_on($1,$2,'regular',$3::date - 1) before, bm.fuel_commission_on($1,$2,'regular',$3::date) after,
              bm.fuel_model_on($1,$2,$3::date) model, bm.fuel_model_on($1,$2,$4::date) earlier`, [tenant, station, month(-1), month(-3)]);
    expect(rates.rows[0]).toEqual({ before: 800, after: 850, model: "commission", earlier: "buy_sell" });
  });

  it("refuses a change that does not start on the 1st of an allowed month, a grade not sold, or a bad rate", async () => {
    expect(await refused(saveFuelEarnings(pool, owner, station, { model: "buy_sell", model_starts_on: month(3), rates: [], rates_start_on: null }))).toBe("fuel_model_start");
    expect(await refused(saveFuelEarnings(pool, owner, station, { model: "buy_sell", model_starts_on: `${month(1).slice(0, 8)}15`, rates: [], rates_start_on: null }))).toBe("fuel_model_start");
    expect(await refused(saveFuelEarnings(pool, owner, station, { model: "commission", model_starts_on: null, rates: [{ product: "regular", rate_e4: 100000 }], rates_start_on: today }))).toBe("fuel_rate_value");
    expect(await refused(saveFuelEarnings(pool, owner, station, { model: "commission", model_starts_on: null, rates: [{ product: "regular", rate_e4: 800 }], rates_start_on: null }))).toBe("fuel_rates_start");
  });

  it("a planned change shows as scheduled; choosing the current model for that month cancels it", async () => {
    const planned = await saveFuelEarnings(pool, owner, station, { model: "buy_sell", model_starts_on: month(1), rates: [], rates_start_on: null });
    expect(planned).toMatchObject({ model: "commission", scheduled: [{ model: "buy_sell", starts_on: month(1) }] });
    const cancelled = await saveFuelEarnings(pool, owner, station, { model: "commission", model_starts_on: month(1), rates: [], rates_start_on: null });
    expect(cancelled.scheduled).toEqual([]);
  });

  it("a closed month locks the model and rates that start in it", async () => {
    await startMonthClosing(pool, owner);
    await asExecutor("UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2", [month(-12), tenant]);
    // Two months back is closed (more than 36 hours after its last day), so it is no longer offered.
    const page = await readFuelEarnings(pool, owner, station);
    expect(page.month_options).not.toContain(month(-2));
    expect(page.month_options).toContain(month(0));
    expect(await refused(saveFuelEarnings(pool, owner, station, { model: "buy_sell", model_starts_on: month(-2), rates: [], rates_start_on: null }))).toBe("fuel_model_start");
    expect(await refused(saveFuelEarnings(pool, owner, station, { model: "commission", model_starts_on: null, rates: [{ product: "diesel", rate_e4: 650 }], rates_start_on: month(-2) }))).toBe("month_closed");
    // The summary the accountant's email uses names it.
    const summary = await asExecutor(`SELECT bm.closed_change_summary(ROW($1::uuid, gen_random_uuid(), $2::uuid, $3::date, $3::date, gen_random_uuid(), 'fuel', 'fuel_commission_rates', NULL, 'UPDATE', NULL,
        '{"product":"regular","starts_on":"2026-10-01","rate_e4":800}'::jsonb, '{"product":"regular","starts_on":"2026-10-01","rate_e4":850}'::jsonb, now())::bm.closed_month_changes) AS s`,
      [tenant, station, month(-2)]);
    expect(summary.rows[0]?.s).toEqual({ label: "Commission · Regular (87) · from 1 Oct 2026", before: "Rate $0.0800", after: "Rate $0.0850" });
  });
});
