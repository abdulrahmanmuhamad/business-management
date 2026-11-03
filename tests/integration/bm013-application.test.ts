import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabasePool, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner } from "@bm/database";
import { createPayoutApplication, createPermanentVendorApplication, getPayoutApplication,
  getPermanentVendorApplication, listPayoutsApplication, listPermanentVendorsApplication } from "../../apps/web/lib/operations.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl === undefined) throw new Error("BM-013 application tests require TEST_DATABASE_URL.");
const pool = createDatabasePool(databaseUrl);
const inspectionUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (inspectionUrl === undefined) throw new Error("BM-013 application tests require TEST_MIGRATION_DATABASE_URL.");
const inspector = createDatabasePool(inspectionUrl);

afterAll(async () => { await pool.end(); await inspector.end(); });

async function fixture() {
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
  await createTenantFoundation(pool, { tenantId, tenantName: "Synthetic BM-013 application tenant",
    legalEntityId, legalEntityName: "Synthetic BM-013 application entity", locationId,
    locationName: "Synthetic BM-013 application location", locationType: "gas_station",
    timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00" });
  const userId = await provisionIdentity(pool, { email: `bm013-app-${randomUUID()}@example.test`,
    name: "Synthetic BM-013 application owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenantId, userId);
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions
    (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
  [sessionId, userId, randomUUID().replaceAll("-", ""), tenantId]);
  return { tenantId, locationId, sessionId };
}

describe("BM-013 six-operation application layer", () => {
  it("creates, lists, and reads canonical vendors and payouts through Foundation", async () => {
    const target = await fixture();
    const vendor = await createPermanentVendorApplication(pool, { sessionId: target.sessionId,
      pathLocationId: target.locationId, name: "  Synthetic Vendor  ", locationIds: [target.locationId],
      idempotencyKey: randomUUID() });
    expect(vendor).toMatchObject({ name: "Synthetic Vendor",
      location_bindings: [{ location_id: target.locationId }] });
    expect(Object.keys(vendor)).toEqual(["id", "version", "name", "location_bindings"]);
    const vendors = await listPermanentVendorsApplication(pool, { sessionId: target.sessionId,
      pathLocationId: target.locationId, limit: 50 });
    expect(vendors.project(null)).toEqual({ items: [vendor], next_cursor: null });
    expect(await getPermanentVendorApplication(pool, { sessionId: target.sessionId,
      pathLocationId: target.locationId, vendorId: vendor.id })).toEqual(vendor);
    expect(await getPermanentVendorApplication(pool, { sessionId: target.sessionId,
      pathLocationId: target.locationId, vendorId: randomUUID() })).toBeNull();

    const created = await createPayoutApplication(pool, { sessionId: target.sessionId, largeAmountConfirmed: true,
      locationId: target.locationId, idempotencyKey: randomUUID(), body: {
        occurredAt: new Date().toISOString(), shiftAssignmentId: null, method: "Check", purpose: "Vendor",
        amount: { currency: "USD", minorUnits: "9007199254740993" },
        vendor: { kind: "permanent", vendorId: vendor.id }, invoiceNumber: "INV-APPLICATION"
      } });
    expect(created).toMatchObject({ location_id: target.locationId, purpose: "Vendor",
      amount: { currency: "USD", minor_units: "9007199254740993" }, vendor_id: vendor.id,
      invoice_number: "INV-APPLICATION", projection: "authorized" });
    const recordId = String(created.id), businessDate = String(created.business_date);
    expect(await getPayoutApplication(pool, { sessionId: target.sessionId,
      locationId: target.locationId, recordId })).toEqual(created);
    expect(await getPayoutApplication(pool, { sessionId: target.sessionId,
      locationId: target.locationId, recordId: randomUUID() })).toBeNull();
    const payouts = await listPayoutsApplication(pool, { sessionId: target.sessionId,
      locationId: target.locationId, businessDate, limit: 50 });
    expect(payouts.project(null)).toEqual({ items: [created], next_cursor: null });
    expect(Object.keys(payouts.project(null))).toEqual(["items", "next_cursor"]);
  });

  it("preserves vendor idempotency and atomic normalized-name conflict semantics", async () => {
    const target = await fixture(), key = randomUUID();
    const command = { sessionId: target.sessionId, pathLocationId: target.locationId,
      name: "  Concurrent Vendor  ", locationIds: [target.locationId], idempotencyKey: key };
    const first = await createPermanentVendorApplication(pool, command);
    await expect(createPermanentVendorApplication(pool, command)).resolves.toEqual(first);
    await expect(createPermanentVendorApplication(pool, { ...command, name: "Changed Vendor" }))
      .rejects.toMatchObject({ conflictKind: "IDEMPOTENCY_CONFLICT" });
    const attempts = await Promise.allSettled([
      createPermanentVendorApplication(pool, { ...command, name: "Race Vendor", idempotencyKey: randomUUID() }),
      createPermanentVendorApplication(pool, { ...command, name: " RACE  VENDOR ", idempotencyKey: randomUUID() })
    ]);
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(attempts.find((result) => result.status === "rejected")).toMatchObject({
      status: "rejected", reason: { conflictKind: "STATE_CONFLICT" }
    });
    const state = await inspector.query<{ vendors: string; commands: string; audits: string }>(
      `SELECT (SELECT count(*) FROM bm.permanent_vendors WHERE tenant_id=$1)::text AS vendors,
              (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1)::text AS commands,
              (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1 AND record_type='vendor')::text AS audits`, [target.tenantId]);
    expect(state.rows[0]).toEqual({ vendors: "2", commands: "2", audits: "2" });
  });

  it("deduplicates payout replay and freezes multi-page application traversal", async () => {
    const target = await fixture(), key = randomUUID();
    const body = (occurredAt: string, minorUnits = "9007199254740993") => ({ occurredAt,
      shiftAssignmentId: null, method: "Cash" as const, purpose: "Owner Expense" as const,
      amount: { currency: "USD", minorUnits } });
    const command = { sessionId: target.sessionId, largeAmountConfirmed: true, locationId: target.locationId,
      idempotencyKey: key, body: body("2026-09-18T12:00:00-04:00") };
    const first = await createPayoutApplication(pool, command);
    await expect(createPayoutApplication(pool, command)).resolves.toEqual(first);
    await expect(createPayoutApplication(pool, { ...command, body: body("2026-09-18T12:00:00-04:00", "2") }))
      .rejects.toMatchObject({ conflictKind: "IDEMPOTENCY_CONFLICT" });
    await createPayoutApplication(pool, { ...command, idempotencyKey: randomUUID(),
      body: body("2026-09-18T13:00:00-04:00") });
    const page1 = await listPayoutsApplication(pool, { sessionId: target.sessionId,
      locationId: target.locationId, businessDate: "2026-09-18", limit: 1 });
    const projected1 = page1.project("cursor-1");
    expect(projected1.items).toHaveLength(1);
    const later = await createPayoutApplication(pool, { ...command, idempotencyKey: randomUUID(),
      body: body("2026-09-18T14:00:00-04:00") });
    const page2 = await listPayoutsApplication(pool, { sessionId: target.sessionId,
      locationId: target.locationId, businessDate: "2026-09-18", limit: 1,
      continuation: { snapshotId: page1.foundation.snapshotId, asOf: page1.foundation.asOf,
        after: page1.foundation.nextKey ?? undefined } });
    expect([...projected1.items, ...page2.project(null).items].map((item) => item.id)).not.toContain(later.id);
    const state = await inspector.query<{ payouts: string; commands: string; audits: string; outbox: string }>(
      `SELECT (SELECT count(*) FROM bm.operation_records WHERE tenant_id=$1 AND kind='payout')::text AS payouts,
              (SELECT count(*) FROM bm.idempotency_records WHERE tenant_id=$1)::text AS commands,
              (SELECT count(*) FROM bm.audit_events WHERE tenant_id=$1 AND record_type='payout')::text AS audits,
              (SELECT count(*) FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='payout')::text AS outbox`, [target.tenantId]);
    expect(state.rows[0]).toEqual({ payouts: "3", commands: "3", audits: "3", outbox: "3" });
    const eventRows = await inspector.query<{ payload: unknown }>(
      `SELECT payload FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='payout' ORDER BY occurred_at`, [target.tenantId]);
    expect(JSON.stringify(eventRows.rows)).not.toMatch(/9007199254740993|normalized|snapshot|storage|provider/iu);
  });
});
