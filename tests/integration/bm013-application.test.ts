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

afterAll(async () => pool.end());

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

    const created = await createPayoutApplication(pool, { sessionId: target.sessionId,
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
});
