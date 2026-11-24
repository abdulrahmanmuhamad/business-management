import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, archiveVendor, assignLocation, createDatabasePool, createPayout, createTenantFoundation, delegatePermission, deleteVendor,
  listPermanentVendors, provisionIdentity, provisionTenantPrimaryOwner, readLandingMoneyOut, readVendorDirectory, readVendorPayouts, saveVendor, type CreatePayoutInput
} from "@bm/database";

// Owner, 14 Nov 2026: the Vendors page. One vendor list for the business; add to many locations at once; rename, archive and
// delete; what was paid per vendor; a manager works only at their own locations.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspector = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspector.end()]); });

interface Actor { userId: string; membershipId: string; sessionId: string }
interface World { tenantId: string; a: string; b: string; owner: Actor }

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenantId]);
  return id;
}
async function world(): Promise<World> {
  const tenantId = randomUUID(), legalEntityId = randomUUID(), a = randomUUID(), b = randomUUID();
  await createTenantFoundation(pool, { tenantId, legalEntityId, locationId: a, tenantName: "Synthetic vendors tenant", legalEntityName: "Synthetic vendors entity",
    locationName: "Gas station", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00" });
  await inspector.query(`INSERT INTO bm.locations (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
    VALUES ($1,$2,$3,'Restaurant','restaurant','America/New_York','USD',2,'22:00','04:00')`, [tenantId, b, legalEntityId]);
  const userId = await provisionIdentity(pool, { email: `vendors-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  return { tenantId, a, b, owner: { userId, membershipId, sessionId: await session(userId, tenantId) } };
}
async function manager(w: World, locationId: string, role: "manager" | "employee" = "manager", authority = true): Promise<Actor> {
  const userId = await provisionIdentity(pool, { email: `vendors-${role}-${randomUUID()}@example.test`, name: `Synthetic ${role}`, emailVerified: true });
  const membershipId = await addTenantMembership(pool, { tenantId: w.tenantId, actorUserId: w.owner.userId, subjectUserId: userId, role, idempotencyKey: randomUUID() });
  await inspector.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z', updated_at=statement_timestamp() WHERE tenant_id=$1 AND id=$2", [w.tenantId, membershipId]);
  await assignLocation(pool, { tenantId: w.tenantId, actorUserId: w.owner.userId, membershipId, locationId, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  if (authority) {
    await delegatePermission(pool, { tenantId: w.tenantId, actorUserId: w.owner.userId, subjectMembershipId: membershipId,
      grant: { locationId, feature: "operations", actions: ["view", "manage_settings"], fields: ["operations.vendors"], canDelegate: false }, idempotencyKey: randomUUID() });
  }
  return { userId, membershipId, sessionId: await session(userId, w.tenantId) };
}
const save = (sessionId: string, name: string, locationIds: string[], more: { vendorId?: string | null; join?: boolean } = {}) =>
  saveVendor(pool, { sessionId, vendorId: more.vendorId ?? null, name, locationIds, joinExisting: more.join ?? false, key: randomUUID() });
const payout = (w: World, overrides: Partial<CreatePayoutInput>) => createPayout(pool, { sessionId: w.owner.sessionId, locationId: w.a, occurredAt: "2026-09-17T12:00:00-04:00",
  shiftAssignmentId: null, method: "Cash", purpose: "Vendor", amount: { currency: "USD", minorUnits: "100" }, invoiceNumber: "INV-1", idempotencyKey: randomUUID(), ...overrides });
const directory = (sessionId: string, locationId: string | null = null, showArchived = false) =>
  readVendorDirectory(pool, { sessionId, locationId, from: "2026-09-01", through: "2026-09-30", showArchived });
const code = (code: string) => ({ code });

describe("Vendors page", () => {
  it("adds a vendor to every location at once, and a taken name is offered instead of failing", async () => {
    const w = await world();
    const made = await save(w.owner.sessionId, "  Pepsi Bottling ", [w.a, w.b]);
    expect(made.status).toBe("created");
    expect(made.vendor).toMatchObject({ name: "Pepsi Bottling", archived: false, location_ids: [w.a, w.b].sort() });
    const again = await save(w.owner.sessionId, "PEPSI   bottling", [w.a]);
    expect(again).toMatchObject({ status: "exists", vendor: { id: made.vendor.id } });

    const solo = await save(w.owner.sessionId, "Local Eggs", [w.a]);
    const joined = await save(w.owner.sessionId, "local eggs", [w.b], { join: true });
    expect(joined).toMatchObject({ status: "linked", vendor: { id: solo.vendor.id, location_ids: [w.a, w.b].sort() } });
    // Both locations' payout lists show them.
    for (const location of [w.a, w.b]) {
      const names = (await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: location })).items.map((item) => item.name).sort();
      expect(names).toEqual(["Local Eggs", "Pepsi Bottling"]);
    }
  });

  it("totals what was paid per vendor in a period, groups Other names, and drills into one vendor", async () => {
    const w = await world();
    const vendor = (await save(w.owner.sessionId, "Coca-Cola", [w.a, w.b])).vendor;
    await save(w.owner.sessionId, "Quiet Supplier", [w.a]);
    await payout(w, { method: "Check", checkNumber: "1001", amount: { currency: "USD", minorUnits: "100000" }, vendor: { kind: "permanent", vendorId: vendor.id }, invoiceNumber: "A1" });
    await payout(w, { locationId: w.b, method: "Cash", amount: { currency: "USD", minorUnits: "25000" }, vendor: { kind: "permanent", vendorId: vendor.id }, invoiceNumber: "B1" });
    await payout(w, { method: "Check", checkNumber: "1002", amount: { currency: "USD", minorUnits: "30000" }, vendor: { kind: "other", otherName: "Joe's Plumbing" }, invoiceNumber: "P1" });
    await payout(w, { amount: { currency: "USD", minorUnits: "999" }, purpose: "Owner Expense", invoiceNumber: undefined });
    await payout(w, { occurredAt: "2026-10-05T12:00:00-04:00", amount: { currency: "USD", minorUnits: "7777" }, vendor: { kind: "permanent", vendorId: vendor.id }, invoiceNumber: "OCT" });

    const all = await directory(w.owner.sessionId);
    expect(all.vendors.map((row) => row.name)).toEqual(["Coca-Cola", "Quiet Supplier"]);
    expect(all.vendors[0]).toMatchObject({ paid_cents: 125000, payouts: 2, cash_cents: 25000, check_cents: 100000, last_paid: "2026-09-17", can_change: true });
    expect(all.vendors[1]).toMatchObject({ paid_cents: 0, payouts: 0, last_paid: null, can_delete: true });
    expect(all.others).toMatchObject([{ name: "Joe's Plumbing", paid_cents: 30000, payouts: 1, check_cents: 30000 }]);
    expect(all.totals).toEqual({ paid_cents: 155000, payouts: 3, cash_cents: 25000, check_cents: 130000 });
    const onlyA = await directory(w.owner.sessionId, w.a);
    expect(onlyA.vendors[0]).toMatchObject({ paid_cents: 100000, payouts: 1 });
    expect(onlyA.totals.paid_cents).toBe(130000);

    const detail = await readVendorPayouts(pool, { sessionId: w.owner.sessionId, vendorId: vendor.id, otherName: null, locationId: null, from: "2026-09-01", through: "2026-09-30" });
    expect(detail.totals).toEqual({ amount_cents: 125000, payouts: 2 });
    expect(detail.payouts.map((row) => [row.location_id === w.a, row.method, row.amount_cents]).sort()).toEqual([[false, "Cash", 25000], [true, "Check", 100000]]);
    expect(detail.by_location).toHaveLength(2);
    const other = await readVendorPayouts(pool, { sessionId: w.owner.sessionId, vendorId: null, otherName: " joe's plumbing", locationId: null, from: "2026-09-01", through: "2026-09-30" });
    expect(other.totals.amount_cents).toBe(30000);
  });

  it("Home's money-out box in one read matches the three vendor directory reads it replaces (PR 5)", async () => {
    const w = await world();
    const coke = (await save(w.owner.sessionId, "Coca-Cola", [w.a])).vendor, pepsi = (await save(w.owner.sessionId, "Pepsi", [w.a])).vendor;
    const cents = (minorUnits: string) => ({ currency: "USD", minorUnits });
    await payout(w, { method: "Check", checkNumber: "2001", amount: cents("100000"), vendor: { kind: "permanent", vendorId: coke.id }, invoiceNumber: "C1" });
    await payout(w, { method: "Cash", amount: cents("2500"), vendor: { kind: "permanent", vendorId: pepsi.id }, invoiceNumber: "P1" });
    await payout(w, { occurredAt: "2026-09-03T12:00:00-04:00", method: "Cash", amount: cents("40000"), vendor: { kind: "other", otherName: "Joe's Plumbing" }, invoiceNumber: "J1" });
    await payout(w, { occurredAt: "2026-09-04T12:00:00-04:00", method: "Cash", amount: cents("1000"), vendor: { kind: "other", otherName: " joe's plumbing" }, invoiceNumber: "J2" });
    await payout(w, { occurredAt: "2026-09-05T12:00:00-04:00", method: "Cash", amount: cents("500"), vendor: { kind: "other", otherName: "Ice man" }, invoiceNumber: "I1" });
    await payout(w, { occurredAt: "2026-08-20T12:00:00-04:00", method: "Check", checkNumber: "1999", amount: cents("7000"), vendor: { kind: "permanent", vendorId: pepsi.id }, invoiceNumber: "P0" });
    // Not this store, and after the chosen day: neither counts.
    await payout(w, { locationId: w.b, amount: cents("9900"), vendor: { kind: "other", otherName: "Other store" }, invoiceNumber: "B1" });
    await payout(w, { occurredAt: "2026-09-20T12:00:00-04:00", amount: cents("8800"), vendor: { kind: "other", otherName: "Later" }, invoiceNumber: "L1" });
    const read = (from: string, through: string) => readVendorDirectory(pool, { sessionId: w.owner.sessionId, locationId: w.a, from, through, showArchived: true });
    const [month, day, last] = await Promise.all([read("2026-09-01", "2026-09-17"), read("2026-09-17", "2026-09-17"), read("2026-08-01", "2026-08-31")]);
    const top = [...month.vendors.map((v) => ({ name: v.name, cents: v.paid_cents })), ...month.others.map((v) => ({ name: v.name, cents: v.paid_cents }))]
      .filter((v) => v.cents > 0).sort((a, b) => b.cents - a.cents).slice(0, 3);
    expect(await readLandingMoneyOut(pool, { sessionId: w.owner.sessionId, locationId: w.a, date: "2026-09-17" })).toEqual({
      today_cents: day.totals.paid_cents, today_cash_cents: day.totals.cash_cents, today_check_cents: day.totals.check_cents,
      month_cents: month.totals.paid_cents, last_month_cents: last.totals.paid_cents, top });
    // Both spellings of the Other payee are one payee; which spelling shows depends on the database's sort order.
    expect(top.map((v) => v.name.toLowerCase())).toEqual(["coca-cola", "joe's plumbing", "pepsi"]);
    // The same people may read it: an employee may not.
    const employee = await manager(w, w.a, "employee", false);
    await expect(readLandingMoneyOut(pool, { sessionId: employee.sessionId, locationId: w.a, date: "2026-09-17" })).rejects.toMatchObject(code("BM404"));
  });

  it("renames a vendor (old payouts follow), refuses a taken name, and edits the locations", async () => {
    const w = await world();
    const vendor = (await save(w.owner.sessionId, "Pepsi", [w.a, w.b])).vendor;
    await save(w.owner.sessionId, "Frito-Lay", [w.a]);
    await payout(w, { vendor: { kind: "permanent", vendorId: vendor.id } });
    await expect(save(w.owner.sessionId, "frito-lay", [w.a, w.b], { vendorId: vendor.id })).rejects.toMatchObject({ code: "BM409" });
    const renamed = await save(w.owner.sessionId, "Pepsi Bottling", [w.a, w.b], { vendorId: vendor.id });
    expect(renamed).toMatchObject({ status: "saved", vendor: { name: "Pepsi Bottling", version: 2 } });
    expect((await directory(w.owner.sessionId)).vendors.map((row) => row.name)).toEqual(["Frito-Lay", "Pepsi Bottling"]);
    expect((await readVendorPayouts(pool, { sessionId: w.owner.sessionId, vendorId: vendor.id, otherName: null, locationId: null, from: "2026-09-01", through: "2026-09-30" })).name).toBe("Pepsi Bottling");

    // Unlink the restaurant: it disappears from that payout list, stays at the station; the old payout stays.
    await save(w.owner.sessionId, "Pepsi Bottling", [w.a], { vendorId: vendor.id });
    expect((await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: w.b })).items).toHaveLength(0);
    expect((await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: w.a })).items.map((item) => item.name).sort()).toEqual(["Frito-Lay", "Pepsi Bottling"]);
    await expect(save(w.owner.sessionId, "Pepsi Bottling", [], { vendorId: vendor.id })).rejects.toMatchObject({ constraint: "vendor_needs_location" });
    await save(w.owner.sessionId, "Pepsi Bottling", [w.a, w.b], { vendorId: vendor.id });
    expect((await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: w.b })).items).toHaveLength(1);
  });

  it("archives a vendor out of the payout list but keeps its payouts, and brings it back", async () => {
    const w = await world();
    const vendor = (await save(w.owner.sessionId, "Archive Me", [w.a])).vendor;
    await payout(w, { vendor: { kind: "permanent", vendorId: vendor.id } });
    expect((await archiveVendor(pool, { sessionId: w.owner.sessionId, vendorId: vendor.id, archive: true })).status).toBe("archived");
    expect((await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: w.a })).items).toHaveLength(0);
    await expect(payout(w, { vendor: { kind: "permanent", vendorId: vendor.id } })).rejects.toMatchObject({ code: "BM404" });
    const hidden = await directory(w.owner.sessionId, null, false);
    expect(hidden.vendors).toMatchObject([{ name: "Archive Me", archived: true, paid_cents: 100 }]);
    await archiveVendor(pool, { sessionId: w.owner.sessionId, vendorId: vendor.id, archive: false });
    expect((await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: w.a })).items).toHaveLength(1);
    // Joining an archived vendor by name asks to restore it instead.
    await archiveVendor(pool, { sessionId: w.owner.sessionId, vendorId: vendor.id, archive: true });
    expect(await save(w.owner.sessionId, "archive me", [w.a], { join: true })).toMatchObject({ status: "archived" });
  });

  it("deletes a vendor with no payouts for good, refuses one with payouts, and frees the name", async () => {
    const w = await world();
    const used = (await save(w.owner.sessionId, "Used", [w.a, w.b])).vendor;
    const unused = (await save(w.owner.sessionId, "Unused", [w.a, w.b])).vendor;
    await payout(w, { vendor: { kind: "permanent", vendorId: used.id } });
    await expect(deleteVendor(pool, { sessionId: w.owner.sessionId, vendorId: used.id })).rejects.toMatchObject({ constraint: "vendor_has_payouts" });
    expect(await deleteVendor(pool, { sessionId: w.owner.sessionId, vendorId: unused.id })).toEqual({ status: "deleted" });
    for (const table of ["permanent_vendors", "permanent_vendor_locations", "permanent_vendor_lifecycle_facts", "permanent_vendor_location_lifecycle_facts"]) {
      const rows = await inspector.query(`SELECT 1 FROM bm.${table} WHERE tenant_id=$1 AND ${table === "permanent_vendors" ? "id" : "vendor_id"}=$2`, [w.tenantId, unused.id]);
      expect(rows.rowCount).toBe(0);
    }
    expect((await save(w.owner.sessionId, "Unused", [w.a])).status).toBe("created");
    // Everyone else still cannot change or remove vendor rows directly.
    await expect(inspector.query("UPDATE bm.permanent_vendors SET name='x' WHERE tenant_id=$1 AND id=$2", [w.tenantId, used.id])).rejects.toMatchObject({ code: "55000" });
    await expect(inspector.query("DELETE FROM bm.permanent_vendors WHERE tenant_id=$1 AND id=$2", [w.tenantId, used.id])).rejects.toMatchObject({ code: "55000" });
  });

  it("lets a manager work only at their own locations", async () => {
    const w = await world();
    const boss = await manager(w, w.a);
    const shared = (await save(w.owner.sessionId, "Shared Supplier", [w.a, w.b])).vendor;
    const mine = (await save(boss.sessionId, "Manager Added", [w.a])).vendor;
    await expect(save(boss.sessionId, "Elsewhere", [w.b])).rejects.toMatchObject(code("42501"));
    await expect(save(boss.sessionId, "Both", [w.a, w.b])).rejects.toMatchObject(code("42501"));

    const view = await directory(boss.sessionId);
    expect(view.locations.map((place) => place.id)).toEqual([w.a]);
    expect(view.vendors.find((row) => row.id === shared.id)).toMatchObject({ can_change: false, can_delete: false, other_locations: true });
    expect(view.vendors.find((row) => row.id === mine.id)).toMatchObject({ can_change: true, can_delete: true, other_locations: false });
    // Not the owner's vendor to rename, archive or delete; the manager's own vendor is theirs.
    await expect(save(boss.sessionId, "Renamed", [w.a], { vendorId: shared.id })).rejects.toMatchObject(code("42501"));
    await expect(archiveVendor(pool, { sessionId: boss.sessionId, vendorId: shared.id, archive: true })).rejects.toMatchObject(code("42501"));
    await expect(deleteVendor(pool, { sessionId: boss.sessionId, vendorId: shared.id })).rejects.toMatchObject(code("42501"));
    expect((await save(boss.sessionId, "Manager Renamed", [w.a], { vendorId: mine.id })).vendor.name).toBe("Manager Renamed");
    // Joining the vendor the owner shares across locations: the manager can drop their own location only.
    await save(boss.sessionId, "Shared Supplier", [], { vendorId: shared.id });
    expect((await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: w.b })).items.map((item) => item.name)).toContain("Shared Supplier");
    expect((await listPermanentVendors(pool, { sessionId: w.owner.sessionId, pathLocationId: w.a })).items.map((item) => item.name)).not.toContain("Shared Supplier");
    await expect(directory(boss.sessionId, w.b)).rejects.toMatchObject(code("BM404"));
    expect(await deleteVendor(pool, { sessionId: boss.sessionId, vendorId: mine.id })).toEqual({ status: "deleted" });
  });

  it("is closed to employees and to managers without the vendor authority", async () => {
    const w = await world();
    const employee = await manager(w, w.a, "employee");
    const weak = await manager(w, w.a, "manager", false);
    await expect(directory(employee.sessionId)).rejects.toMatchObject(code("BM404"));
    await expect(save(employee.sessionId, "Nope", [w.a])).rejects.toMatchObject(code("BM404"));
    await expect(save(weak.sessionId, "Nope", [w.a])).rejects.toBeDefined();
  });
});
