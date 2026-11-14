import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, commitEntryPhotoContent, configureEbt, createDatabasePool, createEbtEntry, createScheduleVersion,
  createTenantFoundation, deleteEbtEntry, getEntryPhotoRecord, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion,
  readEbtDay, readEbtHistory, setCalendarPattern, startEntryPhotoIntake, updateEbtEntry
} from "@bm/database";
import { ledgerEbtCard } from "../../apps/web/lib/dashboard-fuel";

// Owner, 14 Nov 2026: EBT by shift. Shifts = the calendar's shift pattern; photo required; the author changes their own
// entry for 36 hours, managers always; others read only; employees the last 7 days; history for owners and managers.
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("EBT tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), location = randomUUID();
let ownerUser = "", ownerSession = "", aliceSession = "", bobSession = "", today = "", mine = 0, other = 0;
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

async function photo(sessionId: string): Promise<string> {
  const checksum = "e".repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: location, originalFilename: "ebt.jpg", declaredMediaType: "image/jpeg",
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
async function employee(name: string): Promise<{ session: string; relation: string }> {
  const user = await provisionIdentity(pool, { email: `ebt-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: member, locationId: location, role: "employee",
    activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  return { session: await session(user), relation };
}

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location, tenantName: "Synthetic EBT shifts",
    legalEntityName: "Synthetic entity", locationName: "Synthetic EBT station", locationType: "gas_station", timezone: "UTC", currency: "USD",
    currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `ebt-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerSession = await session(ownerUser);
  await configureEbt(pool, { sessionId: ownerSession, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  const alice = await employee("Alice"), bob = await employee("Bob");
  aliceSession = alice.session; bobSession = bob.session;
  // Both are on shift now (employees enter during their shift), a short shift so it sits in one shift of the pattern.
  const start = Math.floor(Date.now() / 60_000) * 60_000 - 50 * 60_000, end = start + 100 * 60_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: location, label: "Synthetic EBT", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    idempotencyKey: randomUUID(), assignments: [alice.relation, bob.relation].map((relation) => ({ employeeLocationId: relation, localDate: iso(start).slice(0, 10),
      localStartAt: iso(start).slice(0, 19), localEndAt: iso(end).slice(0, 19), resolvedStartAt: iso(start), resolvedEndAt: iso(end),
      startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false })) });
  today = (await readEbtDay(pool, { sessionId: ownerSession, locationId: location, businessDate: "2026-01-01" })).today;
  await setCalendarPattern(pool, { sessionId: ownerSession, locationId: location, effectiveFrom: today, expectedVersion: 0, shifts: [
    { label: "Morning", start: "00:00", end: "12:00", staff_needed: 1, duties: [] },
    { label: "Evening", start: "12:00", end: "00:00", staff_needed: 1, duties: [] }] });
  mine = new Date().getUTCHours() < 12 ? 1 : 2; other = mine === 1 ? 2 : 1;
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

describe("EBT by shift", () => {
  it("shows the day's shifts from the shift pattern, with who works them", async () => {
    const data = await readEbtDay(pool, { sessionId: aliceSession, locationId: location, businessDate: today });
    expect(data.shifts.map((shift) => [shift.position, shift.label, shift.start, shift.end])).toEqual([[1, "Morning", "00:00", "12:00"], [2, "Evening", "12:00", "00:00"]]);
    const own = data.shifts.find((shift) => shift.position === mine), not = data.shifts.find((shift) => shift.position === other);
    expect(own).toMatchObject({ mine: true, can_add: true, people: ["Alice", "Bob"] });
    expect(not).toMatchObject({ mine: false, can_add: false });
    expect(data).toMatchObject({ manage: false, total_cents: 0, shifts_entered: 0, shifts_count: 2 });
    // A day without a pattern has one "Whole day" shift.
    const before = await readEbtDay(pool, { sessionId: ownerSession, locationId: location, businessDate: day(-1) });
    expect(before.shifts.map((shift) => shift.label)).toEqual(["Whole day"]);
  });

  it("needs a photo, and only the people of the shift (or a manager) can add to it", async () => {
    await expect(createEbtEntry(pool, { sessionId: aliceSession, locationId: location, businessDate: today, position: mine, amountCents: 18640, note: "", photos: [] }))
      .rejects.toMatchObject({ constraint: "ebt_entry_photo_required" });
    await expect(createEbtEntry(pool, { sessionId: aliceSession, locationId: location, businessDate: today, position: other, amountCents: 100, note: "", photos: [await photo(aliceSession)] }))
      .rejects.toMatchObject({ constraint: "ebt_entry_not_your_shift" });
    const bobPhoto = await photo(bobSession);
    await expect(createEbtEntry(pool, { sessionId: aliceSession, locationId: location, businessDate: today, position: mine, amountCents: 100, note: "", photos: [bobPhoto] }))
      .rejects.toMatchObject({ constraint: "ebt_entry_photo" });
    await createEbtEntry(pool, { sessionId: aliceSession, locationId: location, businessDate: today, position: mine, amountCents: 18640, note: "Slip 1", photos: [await photo(aliceSession)] });
    await createEbtEntry(pool, { sessionId: bobSession, locationId: location, businessDate: today, position: mine, amountCents: 4200, note: "", photos: [bobPhoto] });
    await createEbtEntry(pool, { sessionId: ownerSession, locationId: location, businessDate: today, position: other, amountCents: 0, note: "No EBT", photos: [await photo(ownerSession)] });
    const data = await readEbtDay(pool, { sessionId: aliceSession, locationId: location, businessDate: today });
    expect(data).toMatchObject({ total_cents: 22840, shifts_entered: 2 });
    const own = data.shifts.find((shift) => shift.position === mine);
    expect(own?.total_cents).toBe(22840);
    expect(own?.entries.map((entry) => [entry.created_by, entry.amount_cents, entry.created_by_me, entry.can_change]))
      .toEqual([["Alice", 18640, true, true], ["Bob", 4200, false, false]]);
    // Bob's slip photo is visible to Alice once it is on a saved entry.
    expect(await getEntryPhotoRecord(pool, { sessionId: aliceSession, evidenceId: bobPhoto })).not.toBeNull();
  });

  it("the author or a manager changes or deletes an entry; others cannot", async () => {
    const read = async (sessionId: string) => (await readEbtDay(pool, { sessionId, locationId: location, businessDate: today })).shifts.find((shift) => shift.position === mine)?.entries ?? [];
    const [aliceEntry, bobEntry] = await read(aliceSession);
    if (aliceEntry === undefined || bobEntry === undefined) throw new Error("entries missing");
    await expect(updateEbtEntry(pool, { sessionId: aliceSession, locationId: location, entryId: bobEntry.id, expectedVersion: 1, amountCents: 1, note: "", photos: null }))
      .rejects.toMatchObject({ constraint: "ebt_entry_not_yours" });
    await expect(deleteEbtEntry(pool, { sessionId: aliceSession, locationId: location, entryId: bobEntry.id, expectedVersion: 1 }))
      .rejects.toMatchObject({ constraint: "ebt_entry_not_yours" });
    await updateEbtEntry(pool, { sessionId: aliceSession, locationId: location, entryId: aliceEntry.id, expectedVersion: 1, amountCents: 18650, note: "Slip 1", photos: [await photo(aliceSession)] });
    await expect(updateEbtEntry(pool, { sessionId: aliceSession, locationId: location, entryId: aliceEntry.id, expectedVersion: 1, amountCents: 18660, note: "", photos: null }))
      .rejects.toMatchObject({ constraint: "ebt_entry_version" });
    await updateEbtEntry(pool, { sessionId: ownerSession, locationId: location, entryId: bobEntry.id, expectedVersion: 1, amountCents: 4300, note: "Fixed", photos: null });
    const after = await read(ownerSession);
    expect(after.map((entry) => [entry.amount_cents, entry.edited, entry.updated_by, entry.photos.length, entry.can_change])).toEqual([[18650, true, "Alice", 1, true], [4300, true, "Synthetic owner", 1, true]]);
    // Bob is the author: even after the owner changed it, he may still delete it within 36 hours.
    await deleteEbtEntry(pool, { sessionId: bobSession, locationId: location, entryId: bobEntry.id, expectedVersion: 2 });
    const data = await readEbtDay(pool, { sessionId: ownerSession, locationId: location, businessDate: today });
    expect(data.total_cents).toBe(18650);
    const revisions = await inspect.query<{ action: string }>("SELECT action FROM bm.ebt_entry_revisions WHERE tenant_id=$1 AND entry_id=$2 ORDER BY version", [tenant, bobEntry.id]);
    expect(revisions.rows.map((row) => row.action)).toEqual(["created", "edited", "deleted"]);
  });

  it("after 36 hours only a manager can change the author's entry", async () => {
    const entry = (await readEbtDay(pool, { sessionId: aliceSession, locationId: location, businessDate: today })).shifts.find((shift) => shift.position === mine)?.entries[0];
    if (entry === undefined) throw new Error("entry missing");
    await inspect.query("UPDATE bm.ebt_entries SET created_at = created_at - interval '37 hours' WHERE tenant_id=$1 AND id=$2", [tenant, entry.id]);
    const again = (await readEbtDay(pool, { sessionId: aliceSession, locationId: location, businessDate: today })).shifts.find((shift) => shift.position === mine)?.entries[0];
    expect(again?.can_change).toBe(false);
    await expect(updateEbtEntry(pool, { sessionId: aliceSession, locationId: location, entryId: entry.id, expectedVersion: entry.version, amountCents: 1, note: "", photos: null }))
      .rejects.toMatchObject({ constraint: "ebt_entry_not_yours" });
    await inspect.query("UPDATE bm.ebt_entries SET created_at = created_at + interval '37 hours' WHERE tenant_id=$1 AND id=$2", [tenant, entry.id]);
  });

  it("employees enter the last 7 days only; managers any past day; nobody the future", async () => {
    await expect(createEbtEntry(pool, { sessionId: aliceSession, locationId: location, businessDate: day(-8), position: 0, amountCents: 100, note: "", photos: [await photo(aliceSession)] }))
      .rejects.toMatchObject({ constraint: "ebt_entry_edit_window" });
    await expect(createEbtEntry(pool, { sessionId: ownerSession, locationId: location, businessDate: day(1), position: 1, amountCents: 100, note: "", photos: [await photo(ownerSession)] }))
      .rejects.toMatchObject({ constraint: "ebt_entry_future" });
    await createEbtEntry(pool, { sessionId: ownerSession, locationId: location, businessDate: day(-20), position: 0, amountCents: 50000, note: "", photos: [await photo(ownerSession)] });
  });

  it("history is for owners and managers: every day's shift totals, nothing entered = null", async () => {
    await expect(readEbtHistory(pool, { sessionId: aliceSession, locationId: location, fromDate: day(-30), throughDate: today })).rejects.toMatchObject({ code: "BM404" });
    const history = await readEbtHistory(pool, { sessionId: ownerSession, locationId: location, fromDate: day(-30), throughDate: today });
    expect(history.first_date).toBe(day(-20));
    expect(history.days).toHaveLength(21);
    expect(history.days[0]).toEqual({ date: day(-20), shifts: [{ position: 0, label: "Whole day", cents: 50000 }] });
    expect(history.days[1]?.shifts).toEqual([{ position: 0, label: "Whole day", cents: null }]);
    expect(history.days.at(-1)?.shifts.find((shift) => shift.position === mine)?.cents).toBe(18650);
  });

  it("the dashboard EBT card counts the entered shifts", async () => {
    const card = await ledgerEbtCard(pool, ownerSession, location, day(-20));
    expect(card).toMatchObject({ state: "complete", date: day(-20), subtotal: { currency: "USD", minor_units: "50000" }, reason: "1 of 1 shift entered" });
    const empty = await ledgerEbtCard(pool, ownerSession, location, day(-5));
    expect(empty).toMatchObject({ state: "missing", reason: "0 of 1 shift entered" });
  });
});
