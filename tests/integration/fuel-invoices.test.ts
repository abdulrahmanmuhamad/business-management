import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addFuelLedgerPhoto, addTenantMembership, applyLocationOperationsPreset, assignLocation, claimFuelInvoiceReading, commitEntryPhotoContent, createDatabasePool, createTenantFoundation,
  databaseErrorConstraint, decideFuelPhotoReview, failFuelInvoiceReading, getEntryPhotoRecord, readFuelPhotoReview, removeFuelLedgerPhoto, listFuelInvoices, provisionIdentity, provisionTenantPrimaryOwner, readFuelInvoice, readFuelLedger,
  recordFuelLedgerDelivery, saveFuelEarnings, saveFuelInvoice, saveFuelLedgerSettings, setFuelLedgerStart, settleFuelInvoiceReading, startEntryPhotoIntake,
  startMonthClosing, closeMonthAgain, reopenMonth as reopenMonthNow, listOperationsPhotos, readOperationsPhoto, photoSensitivityAllows, type FuelInvoiceLine
} from "@bm/database";
import { keepClosedMonthCopies } from "./month-copy-worker";
// Migration 209: the closed version is kept before a reopening; run the month-copy worker first, as the app does.
const reopenMonth = async (...args: Parameters<typeof reopenMonthNow>) => { await keepClosedMonthCopies(worker); return reopenMonthNow(...args); };

// Owner, 19 Nov 2026: each delivery at a buy-and-sell station gets its invoice cost (migration 169).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), worker = createDatabasePool(workerUrl);
const tenant = randomUUID(), llc = randomUUID(), station = randomUUID();
let owner = "", manager = "", employee = "", today = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function photo(sessionId: string): Promise<string> {
  const checksum = "c".repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: station, originalFilename: "invoice.jpg", declaredMediaType: "image/jpeg",
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "image/jpeg",
    actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: "local-private",
    storageKey: `tenants/${tenant}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  return intake.id;
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return databaseErrorConstraint(caught) ?? (caught as { code?: string }).code; }
  return undefined;
}
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const month = (offset: number) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
const deliver = async (date: string) => recordFuelLedgerDelivery(pool, { sessionId: owner, locationId: station, businessDate: date,
  items: [{ product: "regular", gross: 6010, net: 6000 }, { product: "premium", gross: 1302, net: 1300 }], photos: [await photo(owner)] });
/** Drain the reading queue and return this business's claim, if any. */
async function claimOurs() {
  for (;;) {
    const claim = await claimFuelInvoiceReading(worker, 30);
    if (claim.status === "idle") return null;
    if (claim.tenant_id === tenant) return claim;
    await failFuelInvoiceReading(worker, claim.record_id, claim.token);
  }
}
// Howard Energy invoice 2713017 (the owner's example).
const howard: FuelInvoiceLine[] = [
  { kind: "fuel", product: "regular", gallons_e3: 6_000_000, price_e6: 2_420_500, amount_cents: 1_452_300 },
  { kind: "fuel", product: "premium", gallons_e3: 1_300_000, price_e6: 2_670_500, amount_cents: 347_165 },
  { kind: "tax", label: "MD motor fuel tax", gallons_e3: 7_300_000, price_e6: 466_000, amount_cents: 340_180 },
  { kind: "tax", label: "Federal excise tax", gallons_e3: 7_300_000, price_e6: 184_000, amount_cents: 134_320 }];

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: station, tenantName: "Synthetic invoices", legalEntityName: "LLC [invoice]",
    locationName: "Belair Crown [invoice]", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `inv-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  for (const role of ["manager", "employee"] as const) {
    const user = await provisionIdentity(pool, { email: `inv-${role}-${randomUUID()}@example.test`, name: role, emailVerified: true });
    const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
    await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: membership, locationId: station, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    if (role === "manager") manager = await session(user); else employee = await session(user);
    // A manager with the usual manager access at the station (as the app gives it).
    if (role === "manager") await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: station, membershipId: membership, kind: "manager",
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    if (role === "manager") {
      // ...with Daily operations switched on at this station.
      const c = await inspect.connect();
      try { await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query("DELETE FROM bm.manager_access_off WHERE tenant_id = $1 AND membership_id = $2 AND area = 'operations'", [tenant, membership]); await c.query("COMMIT"); }
      finally { c.release(); }
    }
  }
  today = (await readFuelLedger(pool, { sessionId: owner, locationId: station, throughDate: "2026-01-01" })).today;
  await saveFuelLedgerSettings(pool, { sessionId: owner, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: "none", capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId: owner, locationId: station, starts: (["regular", "premium"] as const).map(product => ({ product, start_date: month(-3), opening: 5000 })) });
});

describe("delivery invoice cost", () => {
  let record = "";
  it("a delivery opens its invoice as 'Cost missing', asks the reader, and tells the owner and the station's manager", async () => {
    record = (await deliver(today)).record_id;
    const page = await readFuelInvoice(pool, owner, station, record);
    expect(page).toMatchObject({ location_name: "Belair Crown [invoice]", business_date: today, model: "buy_sell", can_manage: true,
      deliveries: [{ product: "regular", net: 6000 }, { product: "premium", net: 1300 }], invoice: { cost_state: "missing", read_state: "reading", version: 1 } });
    expect(page.photos).toHaveLength(1);
    const notices = await inspect.query<{ role: string }>(`SELECT m.role FROM bm.notification_inbox n JOIN bm.tenant_memberships m ON m.tenant_id = n.tenant_id AND m.id = n.recipient_id
      WHERE n.tenant_id = $1 AND n.kind = 'fuel_invoice_missing' AND n.target_id = $2 ORDER BY m.role`, [tenant, record]);
    expect(notices.rows.map(row => row.role)).toEqual(["manager", "primary_owner"]);
    expect((await listFuelInvoices(pool, owner, station, month(0), today)).items).toEqual([
      expect.objectContaining({ record_id: record, cost_state: "missing", total_cents: null })]);
  });

  it("employees cannot open or save it", async () => {
    expect(await refused(readFuelInvoice(pool, employee, station, record))).toBe("BM404");
  });

  it("the reader fills the fields; the reading is kept as read", async () => {
    const claim = await claimOurs();
    expect(claim).toMatchObject({ record_id: record, products: ["regular", "premium"] });
    if (claim === null || claim.status !== "claimed") throw Error("no claim");
    expect(claim.photos).toHaveLength(1);
    await settleFuelInvoiceReading(worker, record, claim.token, { ok: true, supplier: "Howard Energy", invoice_number: "2713017", due_date: "2026-11-18",
      total_cents: 2_273_965, lines: howard });
    const page = await readFuelInvoice(pool, manager, station, record);
    expect(page.invoice).toMatchObject({ cost_state: "missing", read_state: "read", supplier: "Howard Energy", invoice_number: "2713017", due_date: "2026-11-18", lines: howard });
    expect(page.invoice?.read).toMatchObject({ total_cents: 2_273_965, supplier: "Howard Energy" });
  });

  it("the lines must add up to the total; a manager fixes and saves, and the notice goes away", async () => {
    const fixed = howard.map((line, index) => index === 1 ? { ...line, amount_cents: 347_166 } : line);
    const base = { expected_version: 1, supplier: "Howard Energy", invoice_number: "2713017", due_date: "2026-11-18", note: "" };
    expect(await refused(saveFuelInvoice(pool, manager, station, record, { ...base, lines: fixed, total_cents: 2_273_965 }))).toBe("fuel_invoice_total");
    expect(await refused(saveFuelInvoice(pool, manager, station, record, { ...base, invoice_number: " ", lines: howard, total_cents: 2_273_965 }))).toBe("fuel_invoice_header");
    expect(await refused(saveFuelInvoice(pool, employee, station, record, { ...base, lines: howard, total_cents: 2_273_965 }))).toBe("BM404");
    const saved = await saveFuelInvoice(pool, manager, station, record, { ...base, lines: fixed, total_cents: 2_273_966, note: "Premium was a cent off" });
    expect(saved.invoice).toMatchObject({ cost_state: "saved", total_cents: 2_273_966, note: "Premium was a cent off", version: 2, saved_by: "manager" });
    expect(saved.invoice?.read?.lines[1]?.amount_cents).toBe(347_165);
    expect(await refused(saveFuelInvoice(pool, manager, station, record, { ...base, lines: howard, total_cents: 2_273_965 }))).toBe("fuel_invoice_conflict");
    const notices = await inspect.query("SELECT 1 FROM bm.notification_inbox n WHERE n.tenant_id = $1 AND n.target_id = $2", [tenant, record]);
    const visible = await inspect.query<{ allowed: boolean }>("SELECT bm.notification_allowed(n) AS allowed FROM bm.notification_inbox n WHERE n.tenant_id = $1 AND n.target_id = $2", [tenant, record]);
    expect(notices.rows.length).toBe(2);
    expect(visible.rows.every(row => row.allowed === false)).toBe(true);
    expect((await listFuelInvoices(pool, owner, station, month(0), today)).items[0]).toMatchObject({ cost_state: "saved", total_cents: 2_273_966 });
    // Audit SEC-10 (migration 177): the list shows invoice costs only to the people who may open the invoice.
    expect((await listFuelInvoices(pool, manager, station, month(0), today)).items[0]).toMatchObject({ cost_state: "saved", total_cents: 2_273_966 });
    expect(await listFuelInvoices(pool, employee, station, month(0), today)).toEqual({ can_manage: false, items: [] });
  });

  it("a photo added later reads it again while the cost is missing; a failed reading gives up after three tries", async () => {
    const second = (await deliver(day(-1))).record_id;
    let claim = await claimOurs();
    if (claim === null || claim.status !== "claimed") throw Error("no claim");
    await settleFuelInvoiceReading(worker, second, claim.token, { ok: false });
    expect((await readFuelInvoice(pool, owner, station, second)).invoice?.read_state).toBe("unreadable");
    const delivery = await inspect.query<{ id: string }>("SELECT id FROM bm.fuel_ledger_deliveries WHERE tenant_id = $1 AND record_id = $2 LIMIT 1", [tenant, second]);
    await addFuelLedgerPhoto(pool, { sessionId: owner, locationId: station, deliveryId: delivery.rows[0]?.id ?? "", evidenceId: await photo(owner) });
    expect((await readFuelInvoice(pool, owner, station, second)).invoice?.read_state).toBe("reading");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      claim = await claimOurs();
      if (claim === null || claim.status !== "claimed") throw Error("no claim");
      expect(claim.photos).toHaveLength(2);
      await failFuelInvoiceReading(worker, second, claim.token);
    }
    expect(await claimOurs()).toBeNull();
    expect((await readFuelInvoice(pool, owner, station, second)).invoice?.read_state).toBe("unreadable");
  });

  // Station fixes batch 2 (23 Nov 2026, migration 178): the delivery invoice and the cost invoice are separate photos.
  it("the cost invoice photo is read for the cost and never reaches employees; the delivery photo does", async () => {
    const membership = (await inspect.query<{ id: string }>("SELECT m.id FROM bm.tenant_memberships m WHERE m.tenant_id = $1 AND m.role = 'employee'", [tenant])).rows[0]?.id ?? "";
    await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: station, membershipId: membership, kind: "employee", includeCancel: false,
      expectedAssignmentVersion: 1, idempotencyKey: randomUUID() }).catch(() => undefined);
    const record = (await deliver(day(-2))).record_id;
    const first = await claimOurs();
    if (first === null || first.status !== "claimed") throw Error("no claim");
    await failFuelInvoiceReading(worker, record, first.token);
    const delivery = (await inspect.query<{ id: string }>("SELECT id FROM bm.fuel_ledger_deliveries WHERE tenant_id = $1 AND record_id = $2 LIMIT 1", [tenant, record])).rows[0]?.id ?? "";
    // Employees cannot add a photo at all; a manager adds the cost invoice.
    expect(await refused(addFuelLedgerPhoto(pool, { sessionId: employee, locationId: station, deliveryId: delivery, evidenceId: await photo(employee), kind: "cost" }))).toBe("BM404");
    const costPhoto = await photo(manager);
    await addFuelLedgerPhoto(pool, { sessionId: manager, locationId: station, deliveryId: delivery, evidenceId: costPhoto, kind: "cost" });
    // The reader now reads only the cost invoice.
    const claim = await claimOurs();
    if (claim === null || claim.status !== "claimed") throw Error("no claim");
    expect(claim.photos.map((item) => item.evidence_id)).toEqual([costPhoto]);
    await failFuelInvoiceReading(worker, record, claim.token);
    // The invoice page (managers) names each photo's kind.
    expect((await readFuelInvoice(pool, manager, station, record)).photos.map((item) => item.kind)).toEqual(["delivery", "cost"]);
    // The Fuel page: managers see both, employees only the delivery photo.
    const forManager = (await readFuelLedger(pool, { sessionId: manager, locationId: station, throughDate: today })).photos.filter((item) => item.record_id === record);
    expect(forManager.map((item) => item.kind)).toEqual(["delivery", "cost"]);
    const forEmployee = (await readFuelLedger(pool, { sessionId: employee, locationId: station, throughDate: today })).photos.filter((item) => item.record_id === record);
    expect(forEmployee.map((item) => item.kind)).toEqual(["delivery"]);
    // Opening the photo itself: the employee gets the delivery photo, not the cost invoice.
    expect(await getEntryPhotoRecord(pool, { sessionId: employee, evidenceId: forEmployee[0]?.evidence_id ?? "" })).not.toBeNull();
    expect(await getEntryPhotoRecord(pool, { sessionId: employee, evidenceId: costPhoto })).toBeNull();
    expect(await getEntryPhotoRecord(pool, { sessionId: owner, evidenceId: costPhoto })).not.toBeNull();
    // The last delivery photo stays; the cost invoice photo can be removed.
    expect(await refused(removeFuelLedgerPhoto(pool, { sessionId: manager, locationId: station, photoId: forManager[0]?.id ?? "" }))).toBe("fuel_ledger_last_photo");
    await removeFuelLedgerPhoto(pool, { sessionId: manager, locationId: station, photoId: forManager[1]?.id ?? "" });
    expect((await readFuelInvoice(pool, manager, station, record)).photos.map((item) => item.kind)).toEqual(["delivery"]);
  });

  // Owner, 12 Dec 2026 (migration 264): a cost invoice photo always asks the reader, also after the cost was saved; the
  // reading is kept beside the saved lines and never replaces them. A delivery photo still reads only while the cost is missing.
  it("a cost invoice photo added after the cost was saved is read again without changing the saved cost", async () => {
    const record = (await deliver(day(-3))).record_id;
    const first = await claimOurs();
    if (first === null || first.status !== "claimed") throw Error("no claim");
    await failFuelInvoiceReading(worker, record, first.token);
    const saved = await saveFuelInvoice(pool, owner, station, record, { expected_version: 1, supplier: "Howard Energy", invoice_number: "2713018",
      due_date: null, note: "", lines: howard, total_cents: 2_273_965 });
    expect(saved.invoice).toMatchObject({ cost_state: "saved", total_cents: 2_273_965 });
    const delivery = (await inspect.query<{ id: string }>("SELECT id FROM bm.fuel_ledger_deliveries WHERE tenant_id = $1 AND record_id = $2 LIMIT 1", [tenant, record])).rows[0]?.id ?? "";
    await addFuelLedgerPhoto(pool, { sessionId: manager, locationId: station, deliveryId: delivery, evidenceId: await photo(manager) });
    expect((await readFuelInvoice(pool, owner, station, record)).invoice?.read_state).not.toBe("reading");
    const costPhoto = await photo(manager);
    await addFuelLedgerPhoto(pool, { sessionId: manager, locationId: station, deliveryId: delivery, evidenceId: costPhoto, kind: "cost" });
    expect((await readFuelInvoice(pool, owner, station, record)).invoice?.read_state).toBe("reading");
    const claim = await claimOurs();
    if (claim === null || claim.status !== "claimed") throw Error("no claim");
    expect(claim.photos.map((item) => item.evidence_id)).toEqual([costPhoto]);
    const readLines = howard.map((line, index) => index === 0 ? { ...line, amount_cents: 1_452_400 } : line);
    await settleFuelInvoiceReading(worker, record, claim.token, { ok: true, supplier: "Howard Energy", invoice_number: "2713018", due_date: null,
      total_cents: 2_274_065, lines: readLines });
    const after = (await readFuelInvoice(pool, owner, station, record)).invoice;
    expect(after).toMatchObject({ cost_state: "saved", total_cents: 2_273_965, read_state: "read" });
    expect(after?.lines[0]?.amount_cents).toBe(1_452_300);
    expect(after?.read?.lines[0]?.amount_cents).toBe(1_452_400);
  });

  it("a commission station has no delivery cost", async () => {
    await saveFuelEarnings(pool, owner, station, { model: "commission", model_starts_on: month(1), rates: [], rates_start_on: null });
    const c = await inspect.connect();
    try { await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query("UPDATE bm.fuel_earning_models SET starts_on = $1 WHERE tenant_id = $2", [month(0), tenant]); await c.query("COMMIT"); }
    finally { c.release(); }
    const third = (await deliver(today)).record_id;
    expect((await readFuelInvoice(pool, owner, station, third)).invoice).toBeNull();
    expect(await refused(saveFuelInvoice(pool, owner, station, third, { expected_version: 0, supplier: "X", invoice_number: "1", due_date: null, lines: howard, total_cents: 2_273_965, note: "" })))
      .toBe("fuel_invoice_commission");
    expect((await listFuelInvoices(pool, owner, station, month(0), today)).items.map(item => item.record_id)).not.toContain(third);
  });

  it("a closed month locks the invoice", async () => {
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      await c.query("DELETE FROM bm.fuel_earning_models WHERE tenant_id = $1", [tenant]);
      await c.query("COMMIT");
    } finally { c.release(); }
    const old = (await deliver(month(-2))).record_id;
    await startMonthClosing(pool, owner);
    const c2 = await inspect.connect();
    try {
      await c2.query("BEGIN"); await c2.query("SET LOCAL ROLE bm_queue_executor");
      await c2.query("UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2", [month(-3), tenant]);
      await c2.query("COMMIT");
    } finally { c2.release(); }
    const page = await readFuelInvoice(pool, owner, station, old);
    expect(page.closed).toBe(true);
    expect(await refused(saveFuelInvoice(pool, owner, station, old, { expected_version: 1, supplier: "Howard Energy", invoice_number: "1", due_date: null, lines: howard, total_cents: 2_273_965, note: "" })))
      .toBe("month_closed");
    expect(page.reopened ?? null).toBeNull();
    expect(page.can_fix_closed).toBe(false);

    // Post-#190 audit: while the owner reopens it, the form is offered to the owner (and to managers when allowed).
    const opened = await reopenMonth(pool, { sessionId: owner, locationId: station, month: month(-2), reason: "Invoice arrived late", managersMayFix: false });
    const forOwner = await readFuelInvoice(pool, owner, station, old);
    expect(forOwner).toMatchObject({ closed: true, reopened: { managers_may_fix: false }, can_fix_closed: true });
    expect(await readFuelInvoice(pool, manager, station, old)).toMatchObject({ closed: true, can_fix_closed: false });
    expect(await refused(saveFuelInvoice(pool, manager, station, old, { expected_version: forOwner.invoice?.version ?? 0, supplier: "Howard Energy", invoice_number: "1",
      due_date: null, lines: howard, total_cents: 2_273_965, note: "" }))).toBe("month_closed");
    await saveFuelInvoice(pool, owner, station, old, { expected_version: forOwner.invoice?.version ?? 0, supplier: "Howard Energy", invoice_number: "1",
      due_date: null, lines: howard, total_cents: 2_273_965, note: "" });
    const first = opened.reopened[0]?.id ?? "";
    await closeMonthAgain(pool, owner, first);
    await reopenMonth(pool, { sessionId: owner, locationId: station, month: month(-2), reason: "Manager fixes it", managersMayFix: true });
    expect(await readFuelInvoice(pool, manager, station, old)).toMatchObject({ reopened: { managers_may_fix: true }, can_fix_closed: true });
  });
});

// Audit SEC209-04, owner decision 7 (migration 203): old delivery photos stay private until the owner checks them.
describe("old delivery photos to check", () => {
  const executor = async (sql: string, values: unknown[]) => {
    const c = await inspect.connect();
    try { await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
      const rows = (await c.query(sql, values)).rows; await c.query("COMMIT"); return rows; }
    catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
  };
  it("hides an unchecked old photo from staff, lists it only for the owner, and the owner's choice sticks", async () => {
    const shown = (await readFuelLedger(pool, { sessionId: employee, locationId: station, throughDate: today })).photos;
    const photo = shown.find((item) => item.kind === "delivery");
    expect(photo).toBeDefined();
    // As the migration marks every photo added before it.
    await executor("UPDATE bm.fuel_ledger_delivery_photos SET needs_review = true WHERE tenant_id = $1 AND id = $2", [tenant, photo?.id]);
    expect((await readFuelLedger(pool, { sessionId: employee, locationId: station, throughDate: today })).photos.map((item) => item.id)).not.toContain(photo?.id);
    expect((await readFuelLedger(pool, { sessionId: manager, locationId: station, throughDate: today })).photos.map((item) => item.id)).toContain(photo?.id);
    // Anyone but the owner gets an empty list (their Fuel page shows nothing) and cannot decide.
    expect((await readFuelPhotoReview(pool, { sessionId: manager, locationId: station })).items).toEqual([]);
    expect((await readFuelPhotoReview(pool, { sessionId: employee, locationId: station })).items).toEqual([]);
    expect(await refused(decideFuelPhotoReview(pool, { sessionId: manager, locationId: station, photoId: photo?.id ?? "", kind: "delivery" }))).toBe("fuel_photo_review_owner");
    const list = await readFuelPhotoReview(pool, { sessionId: owner, locationId: station });
    expect(list.items.map((item) => item.id)).toEqual([photo?.id]);
    await decideFuelPhotoReview(pool, { sessionId: owner, locationId: station, photoId: photo?.id ?? "", kind: "delivery" });
    expect((await readFuelPhotoReview(pool, { sessionId: owner, locationId: station })).items).toEqual([]);
    expect((await readFuelLedger(pool, { sessionId: employee, locationId: station, throughDate: today })).photos.map((item) => item.id)).toContain(photo?.id);
    const audit = await executor("SELECT details->>'previous_kind' AS before, details->>'kind' AS after FROM bm.audit_events WHERE tenant_id = $1 AND action = 'fuel.photo.reviewed'", [tenant]);
    expect(audit).toEqual([{ before: "delivery", after: "delivery" }]);
  });

  // Post-#227 audit F01 (migration 207): cost and unchecked photos follow the viewer's current role on every path,
  // uploader or not: the Fuel list, the shared evidence record and Documents (list, counts and file).
  it("a cost photo's uploader loses it when made an employee; an unchecked photo is not visible to its uploader", async () => {
    const delivery = (await readFuelLedger(pool, { sessionId: owner, locationId: station, throughDate: today })).deliveries[0];
    expect(delivery).toBeDefined();
    const cost = await photo(manager);
    await addFuelLedgerPhoto(pool, { sessionId: manager, locationId: station, deliveryId: delivery?.id ?? "", evidenceId: cost, kind: "cost" });
    const mine = await photo(employee);
    // An old delivery photo an employee added before only managers could (as migration 203 found them): waiting for review.
    const record = (await executor("SELECT record_id FROM bm.fuel_ledger_delivery_photos WHERE tenant_id = $1 AND evidence_id = $2", [tenant, cost]))[0]?.record_id as string;
    await executor(`INSERT INTO bm.fuel_ledger_delivery_photos (tenant_id, location_id, record_id, evidence_id, added_by, kind, needs_review)
      SELECT $1, $2, $3, $4, s.user_id, 'delivery', true FROM bm_auth.sessions s WHERE s.id = $5`, [tenant, station, record, mine, employee]);
    const fuelPhotos = async (sessionId: string) => {
      const [y, m] = (delivery?.business_date ?? today).split("-").map(Number) as [number, number];
      const days = (await listOperationsPhotos(pool, { sessionId, locationId: station, path: `fuel/${y}/${m}` })).items as { key: string }[];
      const ids: string[] = [];
      for (const d of days) ids.push(...((await listOperationsPhotos(pool, { sessionId, locationId: station, path: `fuel/${y}/${m}/${d.key}` })).items as { evidence_id: string }[]).map((item) => item.evidence_id));
      return ids;
    };
    // While a manager: the cost photo is theirs to see everywhere.
    expect(await getEntryPhotoRecord(pool, { sessionId: manager, evidenceId: cost })).toMatchObject({ id: cost });
    expect(await fuelPhotos(manager)).toContain(cost);
    expect(await readOperationsPhoto(pool, { sessionId: manager, locationId: station, evidenceId: cost })).toMatchObject({ object_id: cost });
    // The employee who took the unchecked photo cannot open it until the owner decides.
    expect(await getEntryPhotoRecord(pool, { sessionId: employee, evidenceId: mine })).toBeNull();
    expect(await fuelPhotos(employee)).not.toContain(mine);
    expect(await refused(readOperationsPhoto(pool, { sessionId: employee, locationId: station, evidenceId: mine }))).toBe("doc_missing");
    expect(await photoSensitivityAllows(pool, { sessionId: employee, evidenceId: mine })).toBe(false);
    // The manager is made an employee: the cost photo they uploaded is gone on every path.
    const member = (await executor(`SELECT m.id FROM bm.tenant_memberships m JOIN bm_auth.sessions s ON s.user_id = m.user_id
      WHERE s.id = $1 AND m.tenant_id = $2`, [manager, tenant]))[0]?.id as string;
    await executor("UPDATE bm.tenant_memberships SET role = 'employee' WHERE tenant_id = $1 AND id = $2", [tenant, member]);
    await executor("UPDATE bm.employee_location_assignments SET location_role = 'employee' WHERE tenant_id = $1 AND employee_membership_id = $2", [tenant, member]);
    try {
      expect(await getEntryPhotoRecord(pool, { sessionId: manager, evidenceId: cost })).toBeNull();
      expect(await photoSensitivityAllows(pool, { sessionId: manager, evidenceId: cost })).toBe(false);
      expect(await fuelPhotos(manager)).not.toContain(cost);
      expect(await refused(readOperationsPhoto(pool, { sessionId: manager, locationId: station, evidenceId: cost }))).toBe("doc_missing");
      // A removed cost photo keeps its restriction.
      const costRow = (await executor("SELECT id FROM bm.fuel_ledger_delivery_photos WHERE tenant_id = $1 AND evidence_id = $2", [tenant, cost]))[0]?.id as string;
      await removeFuelLedgerPhoto(pool, { sessionId: owner, locationId: station, photoId: costRow });
      expect(await photoSensitivityAllows(pool, { sessionId: manager, evidenceId: cost })).toBe(false);
      expect(await photoSensitivityAllows(pool, { sessionId: owner, evidenceId: cost })).toBe(true);
    } finally {
      await executor("UPDATE bm.tenant_memberships SET role = 'manager' WHERE tenant_id = $1 AND id = $2", [tenant, member]);
      await executor("UPDATE bm.employee_location_assignments SET location_role = 'manager' WHERE tenant_id = $1 AND employee_membership_id = $2", [tenant, member]);
    }
    // Once the owner says it is a delivery photo, its uploader (and the station's staff) can see it again.
    const review = (await readFuelPhotoReview(pool, { sessionId: owner, locationId: station })).items.find((item) => item.evidence_id === mine);
    await decideFuelPhotoReview(pool, { sessionId: owner, locationId: station, photoId: review?.id ?? "", kind: "delivery" });
    expect(await getEntryPhotoRecord(pool, { sessionId: employee, evidenceId: mine })).toMatchObject({ id: mine });
    expect(await fuelPhotos(employee)).toContain(mine);
  });
});
