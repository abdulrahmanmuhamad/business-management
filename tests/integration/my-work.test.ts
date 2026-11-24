import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, claimPosReading, commitEntryPhotoContent, createDatabasePool, createScheduleVersion,
  createTenantFoundation, failPosReading, fixPosDoc, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPosDoc, readPosPage,
  listPersonalNotifications, personalNotification, readMyWork, readPosReadStates, readUnreadNotificationCount, saveFuelLedgerDay, setFuelLedgerStart, reviewPosDoc, savePosSetup, settlePosReading, startEntryPhotoIntake, submitPosDoc,
  type PosReading
} from "@bm/database";

// Owner, 23 Nov 2026: "My work" — what each person still owes on their own shifts (migration 180, Codex DASH-01).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), workerPool = createDatabasePool(workerUrl);
const tenant = randomUUID(), location = randomUUID();
interface Person { readonly user: string; readonly member: string; readonly relation: string; readonly session: string }
let owner: Person, manager: Person, closer: Person, cashier: Person, other: Person;

// A fixed-offset zone where it is about midday now, so shifts around "now" stay on one local date.
const zoneHours = (() => { const h = (12 - new Date().getUTCHours() + 24) % 24; return h > 12 ? h - 24 : h; })();
const zoneName = zoneHours === 0 ? "UTC" : `Etc/GMT${zoneHours > 0 ? "-" : "+"}${Math.abs(zoneHours)}`;
const localIso = (ms: number): string => new Date(ms + zoneHours * 3_600_000).toISOString().slice(0, 19);
const today = localIso(Date.now()).slice(0, 10);
const yesterday = localIso(Date.now() - 86_400_000).slice(0, 10);

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function person(name: string, role: "manager" | "employee"): Promise<Person> {
  const user = await provisionIdentity(pool, { email: `pos-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: owner.user, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: owner.user, membershipId: member, locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  // Managers hold everything at their store already (migration 154); employees get the standard employee access.
  if (role === "employee") await applyLocationOperationsPreset(pool, { sessionId: owner.session, locationId: location, membershipId: member, kind: role,
    includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  return { user, member, relation, session: await session(user) };
}
async function publish(shifts: readonly { readonly who: Person; readonly duties: readonly string[] }[]): Promise<void> {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const draft = await createScheduleVersion(pool, { sessionId: owner.session, locationId: location, label: `POS ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() });
  const start = now - 3_600_000, end = now + 3_600_000;
  await publishScheduleVersion(pool, { sessionId: owner.session, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: shifts.map((shift) => ({ employeeLocationId: shift.who.relation, localDate: localIso(start).slice(0, 10), localStartAt: localIso(start), localEndAt: localIso(end),
      resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(), startUtcOffsetSeconds: zoneHours * 3600,
      endUtcOffsetSeconds: zoneHours * 3600, responsibilities: [...shift.duties], overlapApproved: false })) });
}
async function photo(who: Person): Promise<string> {
  const checksum = randomUUID().replaceAll("-", "").padEnd(64, "0").slice(0, 64);
  const intake = await startEntryPhotoIntake(pool, { sessionId: who.session, locationId: location, originalFilename: "report.jpg", declaredMediaType: "image/jpeg",
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId: who.session, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: "image/jpeg",
    actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: "local-private",
    storageKey: `tenants/${tenant}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  return intake.id;
}
const day = (who: Person, date: string, photos: string[]) => submitPosDoc(pool, { sessionId: who.session, locationId: location, key: randomUUID(),
  command: { kind: "day", business_date: date, shift_position: null, register_no: null, photos, not_used: false } });
const till = (who: Person, date: string, position: number, register: number, photos: string[], notUsed = false) => submitPosDoc(pool, {
  sessionId: who.session, locationId: location, key: randomUUID(), command: { kind: "till", business_date: date, shift_position: position, register_no: register, photos, not_used: notUsed } });
/** The worker claims until it gets this report (other tests' leftovers are released), then settles what the reader returned. */
async function readAs(docId: string, reading: PosReading | "fail") {
  for (let i = 0; i < 50; i++) {
    const claim = await claimPosReading(workerPool, 30);
    if (claim.status !== "claimed") throw new Error("report not claimable");
    if (claim.doc_id !== docId) { await failPosReading(workerPool, claim.doc_id, claim.token); continue; }
    expect(claim.photos.length).toBeGreaterThan(0);
    return reading === "fail" ? failPosReading(workerPool, claim.doc_id, claim.token) : settlePosReading(workerPool, claim.doc_id, claim.token, reading);
  }
  throw new Error("report never claimed");
}
const dayReading: PosReading = { ok: true, problem: null, paper_date: today, period: "PERIOD FROM 11/15 TO 11/16", values: {
  total_sales: 1571882, fuel_sales: 1371680, merch_sales: 196010, taxes: 4192, discounts: null, payment_out: 496400,
  grades: [{ name: "unld-1", grade: "regular", gallons: "3375.268", cents: 1148685 }, { name: "PREM", grade: "premium", gallons: "549.181", cents: 222995 }] } };
const tillReading = (shortOver: number): PosReading => ({ ok: true, problem: null, paper_date: null, period: null, values: {
  sales: 331220, tax: 1304, total_sales: 332524, fuel_sales: 244434, merch_sales: 88090, short_over: shortOver } });
beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic my work", legalEntityName: "Synthetic entity",
    locationName: "My work station", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `mw-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  manager = await person("Mona", "manager");
  closer = await person("Sam", "employee");
  cashier = await person("Moataz", "employee");
  other = await person("Nora", "employee");
  await publish([{ who: closer, duties: ["pos_report", "pnc_report"] }, { who: cashier, duties: [] }, { who: manager, duties: [] }]);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

const work = (who: Person) => readMyWork(pool, { sessionId: who.session, locationId: location });
const item = async (who: Person, kind: string) => (await work(who)).items.find((entry) => entry.kind === kind);

describe("My work", () => {
  it("lists only the person's own tasks, for their own shift and date, with the server's today", async () => {
    const mine = await work(closer);
    expect(mine).toMatchObject({ today, duties: { pos: true, pnc: true } });
    expect(mine.shifts).toHaveLength(1);
    expect(mine.shifts[0]).toMatchObject({ date: today, phase: "now" });
    expect(mine.items.map((entry) => entry.kind).sort()).toEqual(["pnc", "pos_day"]);
    expect(await item(closer, "pos_day")).toMatchObject({ state: "todo", date: today, phase: "now" });
    // The PNC day that ends at 10 PM after the shift starts.
    expect((await item(closer, "pnc"))?.state).toBe("todo");
    // No duty, no task: the store's POS and PNC status is not the cashier's work. Nobody without a shift has any.
    expect((await work(cashier)).items).toEqual([]);
    expect(await work(other)).toMatchObject({ items: [], shifts: [], duties: { pos: false, pnc: false } });
    expect((await work(owner)).items).toEqual([]);
  });

  it("follows the day report: reading, check the numbers, done; a flag sends it to the manager", async () => {
    const sent = await day(closer, today, [await photo(closer)]);
    expect(await item(closer, "pos_day")).toMatchObject({ state: "reading", doc_id: sent.id });
    await readAs(sent.id, dayReading);
    expect((await item(closer, "pos_day"))?.state).toBe("check");
    const read = await readPosDoc(pool, { sessionId: closer.session, locationId: location, docId: sent.id });
    const flagged = await reviewPosDoc(pool, { sessionId: closer.session, locationId: location, docId: sent.id, action: "flag", note: "Taxes look wrong", expectedVersion: read.version });
    expect(await item(closer, "pos_day")).toMatchObject({ state: "sent", note: "flagged" });
    await fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id, values: dayReading.values as NonNullable<PosReading["values"]>, expectedVersion: flagged.version });
    expect(await item(closer, "pos_day")).toMatchObject({ state: "done", note: null });
    // A new scan of an accepted report waits for a manager.
    await day(closer, today, [await photo(closer)]);
    expect(await item(closer, "pos_day")).toMatchObject({ state: "reading", note: "rescan" });
  });

  it("asks for the fuel tank closing of the day per grade, done once entered (no monthly variance)", async () => {
    expect(await item(closer, "fuel")).toBeUndefined();
    await setFuelLedgerStart(pool, { sessionId: owner.session, locationId: location, starts: (["regular", "premium"] as const).map((product) => ({ product, start_date: yesterday, opening: 5000 })) });
    expect(await item(closer, "fuel")).toMatchObject({ state: "todo", date: today, missing: ["premium", "regular"] });
    await saveFuelLedgerDay(pool, { sessionId: closer.session, locationId: location, businessDate: today, entries: [{ product: "regular", field: "closing", value: 4000 }] });
    expect(await item(cashier, "fuel")).toMatchObject({ state: "todo", missing: ["premium"] });
    await saveFuelLedgerDay(pool, { sessionId: cashier.session, locationId: location, businessDate: today, entries: [{ product: "premium", field: "closing", value: 3000 }] });
    expect(await item(closer, "fuel")).toMatchObject({ state: "done", missing: [] });
  });

  it("lists the tills of the shift when POS till is on, for everyone working it", async () => {
    await savePosSetup(pool, { sessionId: owner.session, locationId: location, command: { expected_version: 0, till_on: true, alert_minor_units: 2000,
      registers: [{ shift_position: 1, register_no: 1, pos_number: "1", required: true }, { shift_position: 1, register_no: 2, pos_number: null, required: false }] } });
    const page = await readPosPage(pool, { sessionId: cashier.session, locationId: location, date: today });
    const position = page.live_shift?.position ?? 1;
    const tills = (await work(cashier)).items.filter((entry) => entry.kind === "pos_till");
    // The optional register shows only once something was sent for it.
    expect(tills.map((entry) => [entry.register, entry.state])).toEqual(position === 1 ? [[1, "todo"]] : []);
    if (position !== 1) return;
    await till(cashier, page.till_date, 1, 2, [], true);
    const sent = await till(cashier, page.till_date, 1, 1, [await photo(cashier)]);
    expect((await work(cashier)).items.filter((entry) => entry.kind === "pos_till").map((entry) => [entry.register, entry.state]))
      .toEqual([[1, "reading"], [2, "done"]]);
    await readAs(sent.id, tillReading(-500));
    expect((await work(cashier)).items.find((entry) => entry.register === 1)).toMatchObject({ state: "check", doc_id: sent.id });
    // Everyone on the shift sees the shift's tills; the closer's list has them too.
    expect((await work(closer)).items.filter((entry) => entry.kind === "pos_till")).toHaveLength(2);
  });

  it("opens the POS reminder on its own date (NTF-03)", async () => {
    await inspect.query("SELECT set_config('app.tenant_id',$1,false)", [tenant]);
    const reminder = (await inspect.query<{ id: string }>("INSERT INTO bm.pos_report_reminders (tenant_id,location_id,kind,business_date) VALUES ($1,$2,'missing',$3::date) RETURNING id",
      [tenant, location, yesterday])).rows[0]?.id;
    const id = (await inspect.query<{ id: string }>(`INSERT INTO bm.notification_inbox (tenant_id,sequence,recipient_id,location_id,source_key,kind,target_type,target_id,actor)
      VALUES ($1,(SELECT COALESCE(max(sequence),0)+1 FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2),$2,$3,'test-pos-missing','pos_report_missing','pos_report_reminder',$4,'{"kind":"service","service":"notifications-v1"}') RETURNING id`, [tenant, owner.member, location, reminder])).rows[0]?.id;
    const detail = await personalNotification(pool, { sessionId: owner.session, id: String(id) }) as Record<string, unknown>;
    expect(detail.href).toBe(`/pos?location=${location}&date=${yesterday}&tab=day`);
  });

  it("answers the bell's count and a POS photo's reading state with light reads (PR 5)", async () => {
    const list = await listPersonalNotifications(pool, { sessionId: owner.session, limit: 1 });
    expect(await readUnreadNotificationCount(pool, owner.session)).toEqual({ unread_count: list.unread_count, unread_capped: list.unread_capped });
    expect(list.unread_count).toBeGreaterThan(0);
    const sent = await day(closer, yesterday, [await photo(closer)]);
    const states = (who: Person) => readPosReadStates(pool, { sessionId: who.session, locationId: location, ids: [sent.id] });
    expect(await states(closer)).toEqual([{ id: sent.id, read_state: "reading", version: expect.any(Number) as number }]);
    // Only the person who sent it, or someone who manages the store.
    expect(await states(cashier)).toEqual([]);
    await readAs(sent.id, dayReading);
    expect((await states(owner))[0]?.read_state).toBe("read");
    await expect(readPosReadStates(pool, { sessionId: closer.session, locationId: location, ids: [] })).rejects.toMatchObject({ code: "BM422" });
  });
});
