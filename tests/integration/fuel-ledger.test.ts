import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addFuelLedgerPhoto, addTenantMembership, assignLocation, changeFuelLedgerDelivery, commitEntryPhotoContent, createDatabasePool, createScheduleVersion,
  createTenantFoundation, editFuelLedgerTable, getEntryPhotoRecord, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion,
  raiseFuelLedgerAlert, readFuelLedger, readFuelLedgerSummary, recordFuelLedgerDelivery, removeFuelLedgerPhoto, saveFuelLedgerDay, saveFuelLedgerExplanation,
  changeFuelLedgerStart, saveFuelLedgerSettings, setFuelLedgerStart, startEntryPhotoIntake
} from "@bm/database";
import { ledgerFuelCard, withLedgerFuel } from "../../apps/web/lib/dashboard-fuel";
import { fuelFrom, fuelSummary } from "../../apps/web/lib/landing";
import { addDays, ledgerMonth, monthDays, monthOf, shiftMonth, soldForTank, tankNow } from "../../apps/web/lib/fuel-ledger";

// Owner, 13 Nov 2026: the Fuel ledger. Employees enter the last 7 days; owners and managers set up, start, edit the table.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Fuel ledger tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", ownerMember = "", workerSession = "", today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

/** A clean invoice photo the person uploaded for this location (the same path the app uses). */
async function photo(sessionId: string): Promise<string> {
  const checksum = "c".repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: location, originalFilename: "invoice.jpg", declaredMediaType: "image/jpeg",
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "image/jpeg",
    actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: "local-private",
    storageKey: `tenants/${tenant}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  return intake.id;
}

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

  it("records, fixes and removes deliveries (net and gross); every delivery needs an invoice photo", async () => {
    const items = [{ product: "regular" as const, gross: 6540, net: 6502 }, { product: "diesel" as const, gross: 3010, net: 3000 }];
    await expect(recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: today, items, photos: [] }))
      .rejects.toMatchObject({ code: "BM422", constraint: "fuel_ledger_photo_required" });
    const first = await photo(workerSession), second = await photo(workerSession);
    const { ids, record_id: recordId } = await recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: today, items, photos: [first, second] });
    expect(ids).toHaveLength(2);
    // A photo goes with one delivery only, and only the person who uploaded it can attach it.
    await expect(recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: today, items: items.slice(0, 1), photos: [first] }))
      .rejects.toMatchObject({ code: "BM409", constraint: "fuel_ledger_photo_used" });
    await expect(recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: today, items: items.slice(0, 1), photos: [await photo(ownerSession)] }))
      .rejects.toMatchObject({ code: "BM422", constraint: "fuel_ledger_photo" });
    const fixed = await changeFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, deliveryId: ids[0] ?? "", expectedVersion: 1, gross: 6550, net: 6510, cancel: false });
    expect(fixed).toMatchObject({ version: 2, business_date: today });
    await changeFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, deliveryId: ids[1] ?? "", expectedVersion: 1, gross: null, net: null, cancel: true });
    const data = await readFuelLedger(pool, { sessionId: workerSession, locationId: location, throughDate: today });
    expect(data.deliveries.map((item) => [item.product, item.gross, item.net, item.record_id])).toEqual([["regular", 6550, 6510, recordId]]);
    expect(data.photos.map((item) => [item.record_id, item.evidence_id])).toEqual([[recordId, first], [recordId, second]]);
    // Anyone who can open the Fuel page opens the invoice photos, also ones another person uploaded.
    expect(await getEntryPhotoRecord(pool, { sessionId: ownerSession, evidenceId: first })).toMatchObject({ id: first });
  });

  it("a delivery can be recorded for a missed day: employees the last 7 days, owners and managers any past day", async () => {
    const items = [{ product: "premium" as const, gross: 4020, net: 4000 }];
    await recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: day(-3), items, photos: [await photo(workerSession)] });
    await expect(recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: day(-8), items, photos: [await photo(workerSession)] }))
      .rejects.toMatchObject({ code: "BM422", constraint: "fuel_ledger_edit_window" });
    await expect(recordFuelLedgerDelivery(pool, { sessionId: workerSession, locationId: location, businessDate: day(1), items, photos: [await photo(workerSession)] }))
      .rejects.toMatchObject({ code: "BM422" });
    await recordFuelLedgerDelivery(pool, { sessionId: ownerSession, locationId: location, businessDate: day(-8), items, photos: [await photo(ownerSession)] });
    const data = await readFuelLedger(pool, { sessionId: workerSession, locationId: location, throughDate: today });
    expect(data.deliveries.filter((item) => item.product === "premium").map((item) => item.business_date)).toEqual([day(-8), day(-3)]);
  });

  it("owners and managers add and remove invoice photos; the last photo stays; employees cannot", async () => {
    const data = await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today });
    const delivery = data.deliveries.find((item) => item.product === "regular" && item.business_date === today);
    const extra = await photo(ownerSession);
    await expect(addFuelLedgerPhoto(pool, { sessionId: workerSession, locationId: location, deliveryId: delivery?.id ?? "", evidenceId: extra })).rejects.toMatchObject({ code: "BM404" });
    await addFuelLedgerPhoto(pool, { sessionId: ownerSession, locationId: location, deliveryId: delivery?.id ?? "", evidenceId: extra });
    const after = await readFuelLedger(pool, { sessionId: workerSession, locationId: location, throughDate: today });
    const mine = after.photos.filter((item) => item.record_id === delivery?.record_id);
    expect(mine).toHaveLength(3);
    await expect(removeFuelLedgerPhoto(pool, { sessionId: workerSession, locationId: location, photoId: mine[0]?.id ?? "" })).rejects.toMatchObject({ code: "BM404" });
    await removeFuelLedgerPhoto(pool, { sessionId: ownerSession, locationId: location, photoId: mine[0]?.id ?? "" });
    await removeFuelLedgerPhoto(pool, { sessionId: ownerSession, locationId: location, photoId: mine[1]?.id ?? "" });
    await expect(removeFuelLedgerPhoto(pool, { sessionId: ownerSession, locationId: location, photoId: mine[2]?.id ?? "" }))
      .rejects.toMatchObject({ code: "BM422", constraint: "fuel_ledger_last_photo" });
  });

  it("only the owner or a manager edits the table and writes the explanation", async () => {
    const changes = [{ business_date: day(-3), field: "water" as const, value: 2 }, { business_date: day(-3), field: "opening" as const, value: 4900, original: 5100 },
      { business_date: today, field: "delivered" as const, value: 6520, original: 6510 }];
    await expect(editFuelLedgerTable(pool, { sessionId: workerSession, locationId: location, product: "regular", changes })).rejects.toMatchObject({ code: "BM404" });
    await editFuelLedgerTable(pool, { sessionId: ownerSession, locationId: location, product: "regular", changes });
    const row = (await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today })).days
      .find((item) => item.business_date === day(-3) && item.product === "regular");
    expect(row).toMatchObject({ water: 2, opening_override: 4900 });
    // The hand-edited cells are kept with the value they replaced (the red cells); water is not an override.
    const edits = (await readFuelLedger(pool, { sessionId: workerSession, locationId: location, throughDate: today })).edits;
    expect(edits.map((item) => [item.business_date, item.field, item.original, item.value, item.edited_by])).toEqual([
      [day(-3), "opening", 5100, 4900, "Synthetic owner"], [today, "delivered", 6510, 6520, "Synthetic owner"]]);
    // Emptying the cell goes back to the calculated value: it is no longer flagged.
    await editFuelLedgerTable(pool, { sessionId: ownerSession, locationId: location, product: "regular", changes: [{ business_date: today, field: "delivered", value: null, original: 6520 }] });
    expect((await readFuelLedger(pool, { sessionId: workerSession, locationId: location, throughDate: today })).edits.map((item) => item.field)).toEqual(["opening"]);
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

  it("the Dashboard fuel card comes from the ledger: gain/loss, K against L, and missing closings", async () => {
    const card = await ledgerFuelCard(pool, ownerSession, location, today);
    expect(card.state).toBe("incomplete");
    expect(card.date).toBe(day(-1));
    expect(card.items?.map((item) => [item.product, item.closing_entered, item.check])).toEqual([["regular", false, "ok"], ["premium", false, "ok"], ["diesel", false, "ok"]]);
    // Once every tank has yesterday's closing and nothing is over the limit, fuel is complete and the dashboard follows.
    const closings = (["regular", "premium", "diesel"] as const).map((product) => ({ product, field: "closing" as const, value: 100 }));
    await saveFuelLedgerDay(pool, { sessionId: ownerSession, locationId: location, businessDate: day(-1), entries: closings });
    // Today is still going on, so its closing is not in yet. (An earlier test entered 4,200 for regular today; left in, it
    // follows on from yesterday's 100 whenever both days are in the same month, and the check would then depend on the date.)
    await saveFuelLedgerDay(pool, { sessionId: ownerSession, locationId: location, businessDate: today, entries: [{ product: "regular", field: "closing", value: null }] });
    const next = await ledgerFuelCard(pool, ownerSession, location, today);
    expect(next.items?.every((item) => item.closing_entered)).toBe(true);
    const dashboard = await withLedgerFuel(pool, ownerSession, { type: "gas_station", location_id: location, business_date: today, pos: { state: "complete" },
      pnc: { state: "complete" }, ebt: { state: "complete" }, lottery: { state: "disabled" }, fuel: { state: "missing" }, completeness: "incomplete" });
    expect(dashboard.fuel.state).toBe(next.state);
    // Completeness follows every card. On the first day of a month the PNC card shows the last day of the previous month
    // (its receipt is missing in this fixture), so it is worked out from the cards rather than from fuel alone.
    const cards = ["pos", "pnc", "fuel", "ebt", "lottery"].map((key) => String((dashboard as Record<string, { state?: string } | undefined>)[key]?.state));
    expect(dashboard.completeness).toBe(cards.every((state) => ["complete", "disabled", "not_applicable"].includes(state)) ? "complete" : "incomplete");
    expect(next.state).toBe("complete");
    // A restaurant has no fuel card.
    const restaurant = { type: "restaurant", fuel: { state: "not_applicable" } };
    expect(await withLedgerFuel(pool, ownerSession, restaurant)).toBe(restaurant);
  });

  it("only the owner moves the start of the table; days before a later start are kept, not deleted", async () => {
    const before = await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today });
    const original = before.starts.map((start) => ({ product: start.product, start_date: start.start_date, opening: start.opening }));
    const earlier = original.map((start) => ({ ...start, start_date: day(-20), opening: 4000 }));
    await expect(changeFuelLedgerStart(pool, { sessionId: workerSession, locationId: location, starts: earlier })).rejects.toBeDefined();
    await changeFuelLedgerStart(pool, { sessionId: ownerSession, locationId: location, starts: earlier });
    let now = await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today });
    expect(now.starts.map((start) => [start.start_date, start.opening])).toEqual(earlier.map((start) => [start.start_date, 4000]));
    // The owner can now enter a day that was before the old start.
    await saveFuelLedgerDay(pool, { sessionId: ownerSession, locationId: location, businessDate: day(-15), entries: [{ product: "regular", field: "sold", value: 7 }] });
    const later = original.map((start) => ({ ...start, start_date: day(-5) }));
    await changeFuelLedgerStart(pool, { sessionId: ownerSession, locationId: location, starts: later });
    now = await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today });
    expect(now.days.some((row) => row.business_date === day(-15) && row.product === "regular")).toBe(true);
    await changeFuelLedgerStart(pool, { sessionId: ownerSession, locationId: location, starts: original });
  });

  // Audit PERF-HISTORY-01 (migration 204): Home, the chart and the Dashboard card read only the months they show.
  // Every month and day from the bounded read matches the full read over 15 months with gaps, overrides and deliveries.
  it("the bounded summary read gives the same ledger results as the full read", async () => {
    const before = await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today });
    const products = before.starts.map((start) => start.product);
    expect(products.length).toBeGreaterThan(0);
    const first = day(-460);
    await changeFuelLedgerStart(pool, { sessionId: ownerSession, locationId: location, starts: before.starts.map((start) => ({ ...start, start_date: first, opening: 6000 })) });
    for (let offset = -460; offset < 0; offset += 1) {
      for (const [index, product] of [...products, "mid"].entries()) {
        const n = offset + 1000 + index * 7;
        await inspect.query(`INSERT INTO bm.fuel_ledger_days (tenant_id, location_id, business_date, product, sold, closing, opening_override, sold_override, updated_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, [tenant, location, day(offset), product, 400 + (n * 37) % 300,
          n % 9 === 0 ? null : 3000 + (n * 53) % 2000, n % 23 === 0 ? 3500 : null, n % 31 === 0 ? 650 : null, ownerUser]);
        if (n % 6 === 0 && product !== "mid") await inspect.query(`INSERT INTO bm.fuel_ledger_deliveries (tenant_id, id, location_id, business_date, product, gross, net, created_by, updated_by)
          VALUES ($1,$2,$3,$4,$5,4100,4000,$6,$6)`, [tenant, randomUUID(), location, day(offset), product, ownerUser]);
      }
    }
    const full = await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today });
    for (let month = monthOf(first); month <= monthOf(today); month = shiftMonth(month, 1)) {
      const from = addDays(`${month}-01`, -1);
      const part = await readFuelLedgerSummary(pool, { sessionId: workerSession, locationId: location, fromDate: from, throughDate: today });
      expect(part.photos).toEqual([]);
      // Before the window: only each tank's last closing (migration 210), at most one row per product.
      const earlier = part.days.filter((row) => row.business_date < from);
      expect(earlier.every((row) => row.closing !== null)).toBe(true);
      expect(new Set(earlier.map((row) => row.product)).size).toBe(earlier.length);
      expect(part.settings).toEqual(full.settings);
      for (const product of products) {
        for (let later = month; later <= monthOf(today); later = shiftMonth(later, 1)) {
          const a = ledgerMonth(full, product, later), b = ledgerMonth(part, product, later);
          expect({ product, later, k: b.k, j: b.j, rows: b.rows }).toEqual({ product, later, k: a.k, j: a.j, rows: a.rows });
        }
        for (const date of monthDays(month).filter((d) => d <= today && d >= first)) {
          expect(tankNow(part, product, date)).toEqual(tankNow(full, product, date));
          expect(soldForTank(part, product, date)).toEqual(soldForTank(full, product, date));
        }
      }
      // "Last delivery" still finds a delivery made before the window.
      const lastFull = full.deliveries.filter((item) => item.business_date < from).at(-1)?.business_date;
      if (lastFull !== undefined) expect(part.deliveries.some((item) => item.business_date === lastFull)).toBe(true);
    }
    // The Dashboard card from the bounded read is unchanged against a card built from the full read.
    const card = await ledgerFuelCard(pool, ownerSession, location, today);
    const date = addDays(today, -1);
    expect(card.items?.map((item) => [item.product, item.k, item.daily]).sort()).toEqual(products.filter((product) => full.starts.some((start) => start.product === product))
      .map((product) => { const m = ledgerMonth(full, product, monthOf(date)); return [product, m.k, m.rows.find((row) => row.date === date)?.f ?? null]; }).sort());
    // Post-#227 audit F04 (migration 210): with no closing for the last 60 days, Home starts each tank from its last
    // closing plus deliveries since. The whole Home fuel projection (level, percent, days left, low, sales, last
    // delivery) is the same from the bounded read as from the full one.
    await inspect.query("UPDATE bm.fuel_ledger_days SET closing = NULL WHERE tenant_id = $1 AND location_id = $2 AND business_date >= $3", [tenant, location, day(-60)]);
    const fullNow = await readFuelLedger(pool, { sessionId: ownerSession, locationId: location, throughDate: today });
    for (const shown of [today, day(-1), day(-20), day(-45)]) {
      const from = fuelFrom(shown, today);
      const part = await readFuelLedgerSummary(pool, { sessionId: workerSession, locationId: location, fromDate: from, throughDate: today });
      expect(fuelSummary(part, today, shown)).toEqual(fuelSummary(fullNow, today, shown));
    }
    const projected = fuelSummary(fullNow, today, today);
    expect(projected.tanks.some((tank) => tank.now !== null)).toBe(true);
    // The rows it needs stay bounded: one carry-forward closing per tank before the window.
    const bounded = await readFuelLedgerSummary(pool, { sessionId: workerSession, locationId: location, fromDate: fuelFrom(today, today), throughDate: today });
    const carried = bounded.days.filter((row) => row.business_date < fuelFrom(today, today));
    expect(carried.length).toBe(new Set(carried.map((row) => row.product)).size);
    expect(carried.length).toBeLessThanOrEqual(new Set(fullNow.days.map((row) => row.product)).size);
    await changeFuelLedgerStart(pool, { sessionId: ownerSession, locationId: location, starts: before.starts.map((start) => ({ product: start.product, start_date: start.start_date, opening: start.opening })) });
  });
});
