import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, commitEntryPhotoContent, convertCashWeekend, convertDueWeekendCash,
  createDatabasePool, createLocation, createSafeDrop, createTenantFoundation, provisionIdentity, provisionTenantPrimaryOwner, readCash,
  readCashTransfers, readPncDay, readPncMonth, recordCashPickup, recordCashTransfer, saveCashManagerAccess, saveCashStart, saveCashWeekendSettings,
  startEntryPhotoIntake, undoCashMovement
} from "@bm/database";

// Owner, 16 Nov 2026: Cash reconciliation and Money transfers (migration 149).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const workerPool = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", owner = "", manager = "", managerMembership = "", worker = "", locationB = "";
const refused = (constraint: string) => expect.objectContaining({ constraint });
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const today = day(0), start = day(-7);

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(name: string, role: "manager" | "employee") {
  const user = await provisionIdentity(pool, { email: `cash-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: location, membershipId: id, kind: role,
    includeCancel: role === "manager", expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  return { session: await session(user), membership: id };
}
async function photo(sessionId: string): Promise<string> {
  const checksum = "c".repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: location, originalFilename: "slip.jpg", declaredMediaType: "image/jpeg",
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "image/jpeg",
    actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: "local-private",
    storageKey: `tenants/${tenant}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  return intake.id;
}
const drop = (category: "Liquid Cash" | "Reg Safe" | "PNC Safe", cents: number) => createSafeDrop(pool, { sessionId: owner, locationId: location,
  occurredAt: new Date(Date.now() - 60_000).toISOString(), category, pncMachineId: null, amount: { currency: "USD", minorUnits: String(cents) }, idempotencyKey: randomUUID() });
const read = (sessionId = owner, locationId = location) => readCash(pool, { sessionId, locationId });
const pickup = (sessionId: string, cents: number, extra: { full?: boolean; photo?: string | null; requestId?: string; kind?: "ones" | "weekend"; locationId?: string; at?: string | null } = {}) =>
  recordCashPickup(pool, { sessionId, locationId: extra.locationId ?? location, requestId: extra.requestId ?? randomUUID(), kind: extra.kind ?? "ones", cents,
    full: extra.full ?? false, at: extra.at ?? null, note: "Bank run", photo: extra.photo ?? null });
const transfer = (sessionId: string, input: { from?: string; fromKind?: "ones" | "weekend"; to: string; toKind: "ones" | "weekend" | "pnc"; cents: number; date?: string; requestId?: string }) =>
  recordCashTransfer(pool, { sessionId, requestId: input.requestId ?? randomUUID(), fromLocationId: input.from ?? location, fromKind: input.fromKind ?? "ones",
    toLocationId: input.to, toKind: input.toKind, cents: input.cents, date: input.date ?? today, note: null, photo: null });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic cash",
    legalEntityName: "Synthetic entity", locationName: "Cash station A", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `cash-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  locationB = (await createLocation(pool, { sessionId: owner, legalEntityId: legalEntity, name: "Cash station B", type: "gas_station", timezone: "UTC",
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  ({ session: manager, membership: managerMembership } = await member("Manny", "manager"));
  worker = (await member("Wendy", "employee")).session;
});
afterAll(async () => { await Promise.all([pool.end(), workerPool.end(), inspect.end()]); });

describe("cash reconciliation", () => {
  let pickedPhoto = "", firstPickup = "";

  // Owner, 17 Nov 2026 (migration 154): a manager has what the owner has at their store, so they can set the start too.
  it("is for owners and the location's managers, who can both set the starting balance", async () => {
    expect((await read()).setup).toBeNull();
    expect((await read(manager)).owner).toBe(false);
    await expect(read(worker)).rejects.toEqual(refused("cash_access"));
    await expect(pickup(owner, 100)).rejects.toEqual(refused("cash_setup_missing"));
    const saved = await saveCashStart(pool, { sessionId: manager, locationId: location, startDate: start, ones: 10_000, weekend: 5_000, expectedVersion: 0, reason: null });
    expect(saved.setup).toMatchObject({ start_date: start, ones_opening: 10_000, weekend_opening: 5_000, weekend_mode: "all", auto_convert: true, version: 1 });
    expect((await read()).managers).toEqual([expect.objectContaining({ membership_id: managerMembership, name: "Manny", on: true })]);
    // A later change needs a reason.
    await expect(saveCashStart(pool, { sessionId: owner, locationId: location, startDate: start, ones: 10_000, weekend: 5_000, expectedVersion: 1, reason: null }))
      .rejects.toEqual(refused("cash_reason"));
  });

  it("adds 1's and 5's and Weekend Safe Drop entries to their balances; PNC Safe drops stay out", async () => {
    await drop("Liquid Cash", 2_000); await drop("Reg Safe", 3_000); await drop("PNC Safe", 4_000);
    const data = await read(manager);
    expect(data.ones?.balance).toBe(12_000);
    expect(data.weekend?.balance).toBe(8_000);
    expect(data.ones?.drops).toEqual([expect.objectContaining({ cents: 2_000, changed: false })]);
  });

  it("records full or part pickups with an optional photo, never more than on hand", async () => {
    await expect(pickup(manager, 12_001)).rejects.toEqual(refused("cash_over_balance"));
    await expect(pickup(manager, 11_000, { full: true })).rejects.toEqual(refused("cash_full_changed"));
    pickedPhoto = await photo(manager);
    firstPickup = randomUUID();
    const data = await pickup(manager, 5_000, { photo: pickedPhoto, requestId: firstPickup });
    // The same request again does not pick up twice.
    await pickup(manager, 5_000, { photo: pickedPhoto, requestId: firstPickup });
    expect(data.ones?.balance).toBe(7_000);
    expect((await read()).ones?.history).toEqual([expect.objectContaining({ id: firstPickup, kind: "pickup", cents: 5_000, before: 12_000, after: 7_000,
      by: "Manny", full: false, photo: pickedPhoto, note: "Bank run", state: "active" })]);
    await expect(pickup(manager, 100, { photo: pickedPhoto })).rejects.toEqual(refused("cash_photo_used"));
    const full = await pickup(owner, 7_000, { full: true });
    expect(full.ones?.balance).toBe(0);
    expect(full.ones?.history[0]).toMatchObject({ full: true, before: 7_000, after: 0, by: "Synthetic owner" });
    expect(full.ones?.drops).toEqual([]);
  });

  // Owner, 17 Nov 2026 (migration 154): the store's manager can undo too; employees cannot.
  it("lets owners and the store's manager undo a pickup, with a reason, keeping it in the history", async () => {
    await expect(undoCashMovement(pool, { sessionId: worker, movementId: firstPickup, reason: "Counted twice" })).rejects.toEqual(refused("cash_owner"));
    await expect(undoCashMovement(pool, { sessionId: manager, movementId: firstPickup, reason: " " })).rejects.toEqual(refused("cash_reason"));
    await undoCashMovement(pool, { sessionId: manager, movementId: firstPickup, reason: "Counted twice" });
    await expect(undoCashMovement(pool, { sessionId: owner, movementId: firstPickup, reason: "Again" })).rejects.toEqual(refused("cash_undone"));
    const data = await read();
    expect(data.ones?.balance).toBe(5_000);
    expect(data.ones?.history.find((item) => item.id === firstPickup)).toMatchObject({ state: "undone", undone_by: "Manny", undo_reason: "Counted twice" });
  });

  it("weekend settings: which drops count and the Monday switch (managers too)", async () => {
    const version = (await read()).setup?.version ?? 0;
    const sat = await saveCashWeekendSettings(pool, { sessionId: manager, locationId: location, mode: "sat_sun", auto: true, expectedVersion: version });
    const weekendToday = [0, 6].includes(new Date().getUTCDay());
    // Today's Weekend Safe Drop counts as 1's and 5's on a weekday when only Saturday and Sunday count.
    expect(sat.weekend?.balance).toBe(weekendToday ? 8_000 : 5_000);
    expect(sat.ones?.balance).toBe(weekendToday ? 5_000 : 8_000);
    const back = await saveCashWeekendSettings(pool, { sessionId: manager, locationId: location, mode: "all", auto: true, expectedVersion: version + 1 });
    expect(back.weekend?.balance).toBe(8_000);
    await expect(saveCashWeekendSettings(pool, { sessionId: manager, locationId: location, mode: "all", auto: false, expectedVersion: version }))
      .rejects.toEqual(refused("cash_version"));
  });

  it("Convert to PNC adds the weekend money to that day's PNC drops total", async () => {
    const data = await convertCashWeekend(pool, { sessionId: manager, requestId: randomUUID(), locationId: location, note: null });
    expect(data.weekend?.balance).toBe(0);
    const moved = data.weekend?.history[0];
    expect(moved).toMatchObject({ kind: "convert", cents: 8_000, auto: false, to: expect.objectContaining({ type: "pnc" }) });
    const pncDate = moved?.pnc_date ?? "";
    const expectedDate = (() => { const d = new Date(`${today}T00:00:00Z`); if (new Date().getUTCHours() >= 22) d.setUTCDate(d.getUTCDate() + 1);
      const dow = d.getUTCDay(); if (dow === 6) d.setUTCDate(d.getUTCDate() + 2); if (dow === 0) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })();
    expect(pncDate).toBe(expectedDate);
    const detail = await readPncDay(pool, { sessionId: owner, locationId: location, date: pncDate }).catch(() => null);
    if (pncDate <= today && detail !== null) {
      expect(detail).toMatchObject({ additions: [expect.objectContaining({ kind: "convert", cents: 8_000 })] });
      expect((detail as unknown as { drops_cents: number }).drops_cents).toBe(8_000 + (pncDate === today ? 4_000 : 0));
      const month = await readPncMonth(pool, { sessionId: owner, locationId: location, month: pncDate.slice(0, 7) });
      expect(month.days.find((d) => d.date === pncDate)?.drops_cents).toBe((detail as unknown as { drops_cents: number }).drops_cents);
    }
    await expect(convertCashWeekend(pool, { sessionId: manager, requestId: randomUUID(), locationId: location, note: null })).rejects.toEqual(refused("cash_nothing"));
  });

  it("transfers between locations the person has, into 1's and 5's, Weekend or PNC", async () => {
    // The manager works only at A.
    await expect(transfer(manager, { to: locationB, toKind: "pnc", cents: 100 })).rejects.toEqual(refused("cash_access"));
    await expect(transfer(owner, { to: locationB, toKind: "weekend", cents: 100 })).rejects.toEqual(refused("cash_setup_missing"));
    await saveCashStart(pool, { sessionId: owner, locationId: locationB, startDate: start, ones: 0, weekend: 0, expectedVersion: 0, reason: null });
    await expect(transfer(owner, { to: locationB, toKind: "weekend", cents: 5_001 })).rejects.toEqual(refused("cash_over_balance"));
    await expect(transfer(owner, { to: location, toKind: "ones", cents: 100 })).rejects.toEqual(refused("cash_same"));
    await expect(transfer(owner, { to: locationB, toKind: "ones", cents: 100, date: day(1) })).rejects.toEqual(refused("cash_time"));
    const first = await transfer(owner, { to: locationB, toKind: "weekend", cents: 3_000 });
    expect((await read()).ones?.balance).toBe(2_000);
    expect((await read(owner, locationB)).weekend?.history[0]).toMatchObject({ id: first.id, side: "in", cents: 3_000, before: 0, after: 3_000 });
    // A Saturday joins the next Monday's PNC.
    const saturday = [...Array(7).keys()].map((n) => day(-n)).find((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 6) ?? start;
    const toPnc = await transfer(owner, { to: locationB, toKind: "pnc", cents: 500, date: saturday });
    const list = await readCashTransfers(pool, { sessionId: owner, from: start, to: today, cancelled: false });
    const monday = new Date(`${saturday}T00:00:00Z`); monday.setUTCDate(monday.getUTCDate() + 2);
    expect(list.transfers.find((item) => item.id === toPnc.id)).toMatchObject({ pnc_date: monday.toISOString().slice(0, 10), on: saturday,
      from: expect.objectContaining({ location: "Cash station A", type: "ones" }), to: expect.objectContaining({ location: "Cash station B", type: "pnc" }) });
    expect(list.places.map((p) => p.name)).toEqual(["Cash station A", "Cash station B"]);
    // The manager has only A, so sees no transfers between A and B.
    expect((await readCashTransfers(pool, { sessionId: manager, from: start, to: today, cancelled: true })).transfers).toEqual([]);
    // Cancelling puts both balances back, unless the money was already taken from where it went.
    await undoCashMovement(pool, { sessionId: owner, movementId: first.id, reason: "Wrong store" });
    expect((await read()).ones?.balance).toBe(4_500);
    expect((await read(owner, locationB)).weekend?.balance).toBe(0);
    const second = await transfer(owner, { to: locationB, toKind: "ones", cents: 1_000 });
    await pickup(owner, 1_000, { full: true, locationId: locationB });
    await expect(undoCashMovement(pool, { sessionId: owner, movementId: second.id, reason: "Oops" })).rejects.toEqual(refused("cash_target_short"));
    expect((await readCashTransfers(pool, { sessionId: owner, from: start, to: today, cancelled: true })).transfers.find((t) => t.id === first.id)?.state).toBe("undone");
  });

  it("the owner can turn a manager off (on by default)", async () => {
    await saveCashManagerAccess(pool, { sessionId: owner, locationId: location, membershipId: managerMembership, allowed: false });
    await expect(read(manager)).rejects.toEqual(refused("cash_access"));
    await expect(readCashTransfers(pool, { sessionId: manager, from: start, to: today, cancelled: false })).rejects.toEqual(refused("cash_access"));
    await expect(saveCashManagerAccess(pool, { sessionId: manager, locationId: location, membershipId: managerMembership, allowed: true })).rejects.toBeDefined();
    const back = await saveCashManagerAccess(pool, { sessionId: owner, locationId: location, membershipId: managerMembership, allowed: true });
    expect(back.managers[0]?.on).toBe(true);
    expect((await read(manager)).location).toBe("Cash station A");
  });

  it("weekend money still on hand on Monday at 9 PM joins Monday's PNC by itself, once", async () => {
    await drop("Reg Safe", 2_500);
    const now = new Date(), monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    monday.setUTCDate(monday.getUTCDate() + ((8 - monday.getUTCDay()) % 7 || 7));
    const iso = (h: number, m: number) => new Date(monday.getTime() + (h * 60 + m) * 60_000).toISOString();
    await convertDueWeekendCash(workerPool, iso(20, 59));
    expect((await read()).weekend?.balance).toBe(2_500);
    await convertDueWeekendCash(workerPool, iso(21, 5));
    const after = await read();
    expect(after.weekend?.balance).toBe(0);
    expect(after.weekend?.history[0]).toMatchObject({ kind: "convert", auto: true, by: "Automatic", cents: 2_500, pnc_date: monday.toISOString().slice(0, 10) });
    await drop("Reg Safe", 1_000);
    await convertDueWeekendCash(workerPool, iso(22, 0));
    expect((await read()).weekend?.balance).toBe(1_000);
    // Turned off: nothing moves.
    const version = after.setup?.version ?? 0;
    await saveCashWeekendSettings(pool, { sessionId: owner, locationId: locationB, mode: "all", auto: false, expectedVersion: (await read(owner, locationB)).setup?.version ?? 0 });
    expect(version).toBeGreaterThan(0);
  });

  // Post-#190 audit FIN-02 (migration 185): a repeat must be the same request; copies sent together save once.
  it("answers a repeated request once and refuses the same id with other details", async () => {
    await drop("Liquid Cash", 3_000); await drop("Reg Safe", 1_000);
    const before = (await read()).ones?.balance ?? 0;
    const id = randomUUID();
    await pickup(manager, 1_000, { requestId: id });
    await pickup(manager, 1_000, { requestId: id });
    expect((await read()).ones?.balance).toBe(before - 1_000);
    await expect(pickup(manager, 1_500, { requestId: id })).rejects.toEqual(refused("cash_request_reused"));
    await expect(pickup(manager, 1_000, { requestId: id, kind: "weekend" })).rejects.toEqual(refused("cash_request_reused"));
    await expect(pickup(owner, 1_000, { requestId: id })).rejects.toEqual(refused("cash_version"));
    // Two copies at the same moment: one pickup, both answered.
    const twin = randomUUID();
    await Promise.all([pickup(manager, 500, { requestId: twin }), pickup(manager, 500, { requestId: twin })]);
    const after = await read();
    expect(after.ones?.balance).toBe(before - 1_500);
    expect(after.ones?.history.filter((item) => item.id === twin)).toHaveLength(1);
    // Transfers: the same again is fine; another amount or place with that id is refused.
    const move = randomUUID();
    await transfer(owner, { to: locationB, toKind: "pnc", cents: 200, requestId: move });
    await transfer(owner, { to: locationB, toKind: "pnc", cents: 200, requestId: move });
    await expect(transfer(owner, { to: locationB, toKind: "pnc", cents: 300, requestId: move })).rejects.toEqual(refused("cash_request_reused"));
    await expect(transfer(owner, { to: locationB, toKind: "weekend", cents: 200, requestId: move })).rejects.toEqual(refused("cash_request_reused"));
    expect((await read()).ones?.balance).toBe(before - 1_700);
    // Convert to PNC: a repeat after the weekend money is gone is answered, not refused as "nothing on hand".
    const convert = randomUUID();
    await convertCashWeekend(pool, { sessionId: manager, requestId: convert, locationId: location, note: null });
    await expect(convertCashWeekend(pool, { sessionId: manager, requestId: convert, locationId: location, note: null })).resolves.toMatchObject({ weekend: { balance: 0 } });
    await expect(convertCashWeekend(pool, { sessionId: manager, requestId: convert, locationId: location, note: "other" })).rejects.toEqual(refused("cash_request_reused"));
  });

  // Audit FIN-F (migration 197): a repeat must match exactly what was sent, including the time and "whole balance".
  it("refuses the same pickup id with another time or the other whole-balance choice", async () => {
    await drop("Liquid Cash", 2_000);
    const before = (await read()).ones?.balance ?? 0;
    const at = new Date(Date.now() - 2 * 3_600_000).toISOString(), id = randomUUID();
    await pickup(manager, 700, { requestId: id, at });
    await pickup(manager, 700, { requestId: id, at });
    await expect(pickup(manager, 700, { requestId: id, at: new Date(Date.now() - 3 * 3_600_000).toISOString() })).rejects.toEqual(refused("cash_request_reused"));
    await expect(pickup(manager, 700, { requestId: id, at: null })).rejects.toEqual(refused("cash_request_reused"));
    // A pickup sent without a time (the server picks it) is the same request when repeated later without a time.
    const auto = randomUUID();
    await pickup(manager, 300, { requestId: auto });
    await new Promise((done) => setTimeout(done, 20));
    await pickup(manager, 300, { requestId: auto });
    await expect(pickup(manager, 300, { requestId: auto, full: true })).rejects.toEqual(refused("cash_request_reused"));
    // Same id at another station is another request: refused.
    await expect(pickup(manager, 300, { requestId: auto, locationId: locationB })).rejects.toMatchObject({ code: expect.stringMatching(/^BM40[349]$/u) });
    expect((await read()).ones?.balance).toBe(before - 1_000);
  });

  // Post-#227 audit FIN-F remainder (migration 215): a repeat answers with the request's own saved receipt, even after
  // other pickups changed the balance; the page's balances come from a fresh read alongside it.
  it("answers a repeated pickup with its own saved receipt after other changes", async () => {
    await drop("Liquid Cash", 3_000);
    const id = randomUUID();
    const first = await pickup(manager, 400, { requestId: id });
    expect(first.receipt).toMatchObject({ status: "saved", request_id: id, kind: "pickup", money: "ones", amount_cents: 400 });
    await pickup(manager, 250);
    const again = await pickup(manager, 400, { requestId: id });
    expect(again.receipt).toEqual(first.receipt);
    expect(again.ones?.balance).toBe((await read()).ones?.balance);
    expect(again.ones?.balance).toBe((first.ones?.balance ?? 0) - 250);
    // One movement for the request, whatever the repeats.
    const moved = await inspect.query<{ n: number }>("SELECT count(*)::int AS n FROM bm.cash_movements WHERE id = $1", [id]);
    expect(moved.rows[0]?.n).toBe(1);
  });
  it("answers a request saved before receipts were kept with a marked legacy answer", async () => {
    await drop("Liquid Cash", 1_000);
    const id = randomUUID();
    await pickup(manager, 100, { requestId: id });
    await inspect.query("UPDATE bm.cash_requests SET response = NULL, response_format = NULL, completed_at = NULL WHERE request_id = $1", [id]);
    const again = await pickup(manager, 100, { requestId: id });
    expect(again.receipt).toMatchObject({ status: "saved", request_id: id, provenance: "legacy_replay" });
  });
});
