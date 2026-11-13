import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, changeFuelLedgerDelivery, createDatabasePool, createScheduleVersion, createTenantFoundation,
  editFuelLedgerTable, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, raiseFuelLedgerAlert, readFuelLedger,
  recordFuelLedgerDelivery, saveFuelLedgerDay, saveFuelLedgerExplanation, saveFuelLedgerSettings, setFuelLedgerStart
} from "@bm/database";

// Owner, 13 Nov 2026: the Fuel ledger. Employees enter the last 7 days; owners and managers set up, start, edit the table.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Fuel ledger tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", ownerMember = "", workerSession = "", today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic fuel ledger",
    legalEntityName: "Synthetic entity", locationName: "Synthetic Belair", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `ledger-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  ownerMember = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [tenant, ownerUser])).rows[0]?.id ?? "";
  const worker = await provisionIdentity(pool, { email: `ledger-worker-${randomUUID()}@example.test`, name: "Synthetic worker", emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: worker, role: "employee", idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee",
    activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  workerSession = await session(worker);
  // The employee is on shift now (employees enter Fuel during their shift).
  const start = Math.floor(Date.now() / 1000) * 1000 - 3600_000, end = start + 8 * 3600_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic ledger", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    idempotencyKey: randomUUID(), assignments: [{ employeeLocationId: relation, localDate: iso(start).slice(0, 10), localStartAt: iso(start).slice(0, 19),
      localEndAt: iso(end).slice(0, 19), resolvedStartAt: iso(start), resolvedEndAt: iso(end), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0,
      responsibilities: ["operations"], overlapApproved: false }] });
  today = (await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: "2026-01-01" })).today;
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("fuel ledger", () => {
  it("only the owner or a manager sets up fuel and the starting inventory", async () => {
    const caps = { regular: 12000, premium: 10000, diesel: 8000, mid: null };
    await expect(saveFuelLedgerSettings(pool, { sessionId: workerSession, locationId: location, expectedVersion: 0, dieselEnabled: true, midMode: "split", capacities: caps }))
      .rejects.toMatchObject({ code: "BM404" });
    await saveFuelLedgerSettings(pool, { sessionId: ownerSession, locationId: location, expectedVersion: 0, dieselEnabled: true, midMode: "split", capacities: caps });
    await expect(saveFuelLedgerSettings(pool, { sessionId: ownerSession, locationId: location, expectedVersion: 0, dieselEnabled: true, midMode: "split", capacities: caps }))
      .rejects.toMatchObject({ code: "BM409" });
    const data = await readFuelLedger(pool, { sessionId: workerSession, locationId: location, throughDate: today });
    expect(data.tank_products).toEqual(["regular", "premium", "diesel"]);
    expect(data.sold_products).toEqual(["regular", "premium", "diesel", "mid"]);
    expect(data.can_manage).toBe(false);

    // Nothing can be entered before the starting inventory.
    await expect(saveFuelLedgerDay(pool, { sessionId: workerSession, locationId: location, businessDate: today, entries: [{ product: "regular", field: "sold", value: 10 }] }))
      .rejects.toMatchObject({ code: "BM422", constraint: "fuel_ledger_no_start" });
    const starts = (["regular", "premium", "diesel"] as const).map((product) => ({ product, start_date: day(-10), opening: 5000 }));
    await expect(setFuelLedgerStart(pool, { sessionId: workerSession, locationId: location, starts })).rejects.toMatchObject({ code: "BM404" });
    await setFuelLedgerStart(pool, { sessionId: ownerSession, locationId: location, starts });
    await expect(setFuelLedgerStart(pool, { sessionId: ownerSession, locationId: location, starts: starts.slice(0, 1) }))
      .rejects.toMatchObject({ code: "BM409", constraint: "fuel_ledger_start_exists" });
  });

  it("employees enter and fix the last 7 days; older days only the owner or a manager", async () => {
    await saveFuelLedgerDay(pool, { sessionId: workerSession, locationId: location, businessDate: today, entries: [
      { product: "regular", field: "sold", value: 1000 }, { product: "mid", field: "sold", value: 300 }, { product: "regular", field: "closing", value: 4200 }] });
    await saveFuelLedgerDay(pool, { sessionId: workerSession, locationId: location, businessDate: day(-6), entries: [{ product: "premium", field: "sold", value: 50 }] });
    await expect(saveFuelLedgerDay(pool, { sessionId: workerSession, locationId: location, businessDate: day(-7), entries: [{ product: "premium", field: "sold", value: 50 }] }))
      .rejects.toMatchObject({ code: "BM422", constraint: "fuel_ledger_edit_window" });
    await saveFuelLedgerDay(pool, { sessionId: ownerSession, locationId: location, businessDate: day(-7), entries: [{ product: "premium", field: "sold", value: 50 }] });
    await expect(saveFuelLedgerDay(pool, { sessionId: workerSession, locationId: location, businessDate: day(1), entries: [{ product: "premium", field: "sold", value: 50 }] }))
      .rejects.toMatchObject({ code: "BM422" });
    // Mid grade has no tank here: no closing for it.
    await expect(saveFuelLedgerDay(pool, { sessionId: workerSession, locationId: location, businessDate: today, entries: [{ product: "mid", field: "closing", value: 5 }] }))
      .rejects.toMatchObject({ code: "BM422" });
  });

  it("records, fixes and removes deliveries (net and gross)", async () => {
    const { ids } = await recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: today,
      items: [{ product: "regular", gross: 6540, net: 6502 }, { product: "diesel", gross: 3010, net: 3000 }] });
    expect(ids).toHaveLength(2);
    const fixed = await changeFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, deliveryId: ids[0] ?? "", expectedVersion: 1, gross: 6550, net: 6510, cancel: false });
    expect(fixed).toMatchObject({ version: 2, business_date: today });
    await changeFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, deliveryId: ids[1] ?? "", expectedVersion: 1, gross: null, net: null, cancel: true });
    const data = await readFuelLedger(pool, { sessionId: workerSession, locationId: location, throughDate: today });
    expect(data.deliveries.map((item) => [item.product, item.gross, item.net])).toEqual([["regular", 6550, 6510]]);
  });

  it("only the owner or a manager edits the table and writes the explanation", async () => {
    const changes = [{ business_date: day(-3), field: "water" as const, value: 2 }, { business_date: day(-3), field: "opening" as const, value: 4900 }];
    await expect(editFuelLedgerTable(pool, { sessionId: workerSession, locationId: location, product: "regular", changes })).rejects.toMatchObject({ code: "BM404" });
    await editFuelLedgerTable(pool, { sessionId: ownerSession, locationId: location, product: "regular", changes });
    const row = (await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today })).days
      .find((item) => item.business_date === day(-3) && item.product === "regular");
    expect(row).toMatchObject({ water: 2, opening_override: 4900 });
    const month = `${today.slice(0, 7)}-01`;
    await expect(saveFuelLedgerExplanation(pool, { sessionId: workerSession, locationId: location, month, product: "regular", explanation: "x" }))
      .rejects.toMatchObject({ code: "BM404" });
    await saveFuelLedgerExplanation(pool, { sessionId: ownerSession, locationId: location, month, product: "regular", explanation: "Meter recalibrated." });
  });

  it("a failed check sends owners and managers one notice per month, tank and reason", async () => {
    const month = `${today.slice(0, 7)}-01`;
    await raiseFuelLedgerAlert(pool, { sessionId: workerSession, locationId: location, month, product: "regular", reason: "variance" });
    await raiseFuelLedgerAlert(pool, { sessionId: workerSession, locationId: location, month, product: "regular", reason: "variance" });
    const notices = (await inspect.query<{ recipient_id: string; kind: string; target_type: string }>(
      "SELECT recipient_id, kind, target_type FROM bm.notification_inbox WHERE tenant_id=$1 AND kind='fuel_variance'", [tenant])).rows;
    expect(notices).toEqual([{ recipient_id: ownerMember, kind: "fuel_variance", target_type: "fuel_month" }]);
  });
});
