import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  listOperationsPhotos, readOperationsPhoto,
  addTenantMembership, applyLocationOperationsPreset, assignLocation, claimPosReading, commitEntryPhotoContent, createDatabasePool, createScheduleVersion,
  createTenantFoundation, decidePosDoc, failPosReading, fixPosDoc, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPosDayGallons, readPosDoc, readPosPage, readPosRange,
  readPosSetup, readSetupChanges, reviewPosDoc, savePosFuelNames, savePosSetup, settlePosReading, setManagerAccess, startEntryPhotoIntake, submitPosDoc,
  type PosReading
} from "@bm/database";
import { landingLocation } from "../../apps/web/lib/landing";
import { salesChart } from "../../apps/web/lib/landing-sales";
import { posSalesReport, posTillsReport } from "../../apps/web/lib/pos-report";

// Owner, 18 Nov 2026: POS day reports and tills (migration 160).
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
const inbox = async (who: Person, kind: string) => Number((await inspect.query<{ n: string }>(
  "SELECT count(*) AS n FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2 AND kind=$3", [tenant, who.member, kind])).rows[0]?.n ?? 0);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic POS", legalEntityName: "Synthetic entity",
    locationName: "POS station [full managers]", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `pos-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  manager = await person("Mona", "manager");
  closer = await person("Sam", "employee");
  cashier = await person("Moataz", "employee");
  other = await person("Nora", "employee");
  await publish([{ who: closer, duties: ["pos_report"] }, { who: cashier, duties: [] }, { who: other, duties: [] }]);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

describe("POS day report", () => {
  let docId = "";
  it("is sent by the shift that sends the POS report, read by the worker and saved after checking", async () => {
    await expect(day(cashier, today, [await photo(cashier)])).rejects.toMatchObject({ constraint: "pos_not_your_shift" });
    await expect(day(closer, localIso(Date.now() - 3 * 86_400_000).slice(0, 10), [await photo(closer)])).rejects.toMatchObject({ constraint: "pos_date" });
    const sent = await day(closer, today, [await photo(closer), await photo(closer)]);
    expect(sent).toMatchObject({ kind: "day", state: "reading", review: "open", mine: true });
    docId = sent.id;
    expect((await readAs(docId, dayReading))).toMatchObject({ status: "succeeded", read: true });
    const read = await readPosDoc(pool, { sessionId: closer.session, locationId: location, docId });
    expect(read).toMatchObject({ state: "read", paper_date: today });
    expect(read.values).toMatchObject({ total_sales: 1571882, grades: [{ name: "UNLD-1", grade: "regular" }, { name: "PREM", grade: "premium" }] });
    expect(read.photos).toHaveLength(2);
    // Other employees do not see the day report.
    expect((await readPosPage(pool, { sessionId: cashier.session, locationId: location, date: today })).day).toBeNull();
    await expect(readPosDoc(pool, { sessionId: cashier.session, locationId: location, docId })).rejects.toMatchObject({ code: "BM404" });
    const saved = await reviewPosDoc(pool, { sessionId: closer.session, locationId: location, docId, action: "save", note: null, expectedVersion: read.version });
    expect(saved.review).toBe("saved");
    // After saving, a new scan waits for a manager or the owner; the saved report stays the one in use (PR 2, FIN-05).
    const rescan = await day(closer, today, [await photo(closer)]);
    expect(rescan).toMatchObject({ candidate: "pending", current: false, state: "reading" });
    const page = await readPosPage(pool, { sessionId: closer.session, locationId: location, date: today });
    expect(page.day).toMatchObject({ id: docId, review: "saved", current: true });
    expect(page.day_pending).toMatchObject({ id: rescan.id, candidate: "pending" });
    // The sender cannot "Looks right" a pending scan; only a manager or owner chooses.
    await expect(reviewPosDoc(pool, { sessionId: closer.session, locationId: location, docId: rescan.id, action: "save", note: null, expectedVersion: rescan.version }))
      .rejects.toMatchObject({ constraint: "pos_doc_version" });
    await expect(decidePosDoc(pool, { sessionId: closer.session, locationId: location, docId: rescan.id, action: "use", note: null, expectedVersion: rescan.version }))
      .rejects.toMatchObject({ code: "BM404" });
    const kept = await decidePosDoc(pool, { sessionId: manager.session, locationId: location, docId: rescan.id, action: "keep", note: "Same paper", expectedVersion: rescan.version });
    expect(kept).toMatchObject({ candidate: "kept_old", current: false, decided_by: "Mona", decide_note: "Same paper" });
    expect((await readPosPage(pool, { sessionId: closer.session, locationId: location, date: today })).day_pending).toBeNull();
    // The fuel names read are remembered for the store.
    expect((await readPosSetup(pool, { sessionId: manager.session, locationId: location })).fuel_names)
      .toEqual([{ printed: "PREM", grade: "premium" }, { printed: "UNLD-1", grade: "regular" }]);
  });

  it("a flag tells managers and the owner; a manager fixes it and both numbers are kept", async () => {
    const sent = await day(manager, yesterday, [await photo(manager)]);
    await readAs(sent.id, { ...dayReading, paper_date: yesterday });
    const flagged = await reviewPosDoc(pool, { sessionId: manager.session, locationId: location, docId: sent.id, action: "flag", note: "Taxes look wrong", expectedVersion: 2 });
    expect(flagged).toMatchObject({ review: "flagged", flag_note: "Taxes look wrong" });
    expect(flagged.reviewed_by).toBeTruthy();
    expect(flagged.reviewed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(await inbox(owner, "pos_flag")).toBe(1);
    expect(await inbox(closer, "pos_flag")).toBe(0);
    await expect(fixPosDoc(pool, { sessionId: closer.session, locationId: location, docId: sent.id, values: dayReading.values as NonNullable<PosReading["values"]>, expectedVersion: flagged.version }))
      .rejects.toMatchObject({ code: "BM404" });
    const values = { ...(dayReading.values as object), taxes: 4200 } as typeof dayReading.values & object;
    await expect(fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id, values, expectedVersion: flagged.version, note: "x".repeat(501) }))
      .rejects.toMatchObject({ constraint: "pos_values" });
    const fixed = await fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id, values, expectedVersion: flagged.version, note: "  Taxes were 42.00  " });
    expect(fixed).toMatchObject({ review: "fixed", fixed: true, fixed_by: "Olivia Owner", fix_note: "Taxes were 42.00", reviewed_by: flagged.reviewed_by });
    expect(fixed.values).toMatchObject({ taxes: 4200 });
    expect(fixed.read_values).toMatchObject({ taxes: 4192 });
    // Bad numbers are refused.
    await expect(fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id, values: { ...values, total_sales: -1 }, expectedVersion: fixed.version }))
      .rejects.toMatchObject({ constraint: "pos_values" });
  });

  it("a report the reader cannot read, or that is not a day report, shows as not read and can still be flagged", async () => {
    const wrong = await day(owner, localIso(Date.now() - 2 * 86_400_000).slice(0, 10), [await photo(owner)]);
    await readAs(wrong.id, { ok: false, problem: "wrong_paper", values: null, paper_date: null, period: null });
    const read = await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: wrong.id });
    expect(read).toMatchObject({ state: "unreadable", problem: "wrong_paper" });
    await expect(reviewPosDoc(pool, { sessionId: owner.session, locationId: location, docId: wrong.id, action: "save", note: null, expectedVersion: read.version }))
      .rejects.toMatchObject({ constraint: "pos_not_read" });
    // The reader failing three times also ends as not read.
    const slow = await day(owner, localIso(Date.now() - 4 * 86_400_000).slice(0, 10), [await photo(owner)]);
    for (let i = 0; i < 3; i++) await readAs(slow.id, "fail");
    expect(await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: slow.id })).toMatchObject({ state: "unreadable", problem: "reader" });
  });

  it("gives the Fuel page the checked report's gallons per grade, rounded to whole gallons", async () => {
    // Saved: UNLD-1 3,375.268 → Regular 3,375; PREM 549.181 → Premium 549. Any employee at the store may read them.
    await expect(readPosDayGallons(pool, { sessionId: cashier.session, locationId: location, date: today }))
      .resolves.toMatchObject({ report: true, gallons: { regular: 3375, premium: 549 }, exact: { regular: "3375.268", premium: "549.181" } });
    // Fixed by the owner: two names for one grade add up, .5 rounds up, "Not fuel" lines are left out.
    const fixedDay = await readPosDayGallons(pool, { sessionId: owner.session, locationId: location, date: yesterday });
    expect(fixedDay).toMatchObject({ report: true, gallons: { regular: 3375, premium: 549 } });
    const sent = await day(owner, localIso(Date.now() - 5 * 86_400_000).slice(0, 10), [await photo(owner)]);
    await readAs(sent.id, dayReading);
    const date = localIso(Date.now() - 5 * 86_400_000).slice(0, 10);
    // Not checked yet: nothing to fill.
    await expect(readPosDayGallons(pool, { sessionId: owner.session, locationId: location, date })).resolves.toMatchObject({ report: false });
    const read = await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id });
    await fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id, expectedVersion: read.version, values: {
      ...(dayReading.values as object), grades: [{ name: "UNLD-1", grade: "regular", gallons: "100.25", cents: 1 }, { name: "UNLD", grade: "regular", gallons: "50.25", cents: 1 },
        { name: "MID", grade: "mid", gallons: "10.4", cents: 1 }, { name: "KERO", grade: "not_fuel", gallons: "9", cents: 1 }] } as NonNullable<PosReading["values"]> });
    expect(await readPosDayGallons(pool, { sessionId: owner.session, locationId: location, date })).toEqual(expect.objectContaining({ gallons: { regular: 151, mid: 10 }, exact: { regular: "150.500", mid: "10.400" } }));
  });

  it("the day report counts for the POS report reminder", async () => {
    const result = await inspect.query<{ in: boolean }>("SELECT bm.pos_report_in($1,$2,$3::date) AS in", [tenant, location, today]);
    expect(result.rows[0]?.in).toBe(true);
  });
});

// Hardening before the first close (22 Nov 2026, migration 174, SEC-06): "Payment out" adds the day's cash payouts,
// payroll included, so only an owner, partner or manager holding Pay at the store sees it.
describe("Payment out is hidden from people who may not see payroll", () => {
  const dayOf = async (who: Person) => (await readPosPage(pool, { sessionId: who.session, locationId: location, date: today }));
  it("an employee with the POS duty sees the day report without Payment out; the owner and a manager with Pay see it", async () => {
    const page = await dayOf(closer);
    expect(page.day).toMatchObject({ payment_out_hidden: true, values: { payment_out: null, total_sales: 1571882 }, read_values: { payment_out: null } });
    expect(page.ops_payment_out).toBeNull();
    const one = await readPosDoc(pool, { sessionId: closer.session, locationId: location, docId: page.day?.id ?? "" });
    expect(one).toMatchObject({ payment_out_hidden: true, values: { payment_out: null } });
    expect(one.ops_payment_out).toBeNull();
    for (const who of [owner, manager]) {
      const full = await dayOf(who);
      expect(full.day?.payment_out_hidden).toBeUndefined();
      expect(full.day?.values).toMatchObject({ payment_out: 496400 });
      expect(typeof full.ops_payment_out).toBe("number");
      expect((await readPosDoc(pool, { sessionId: who.session, locationId: location, docId: full.day?.id ?? "" })).values).toMatchObject({ payment_out: 496400 });
    }
  });

  it("a manager whose Pay switch is off is treated like an employee, in the page, the period report and fixing", async () => {
    await setManagerAccess(pool, { sessionId: owner.session, locationId: location, membershipId: manager.member, area: "pay", on: false });
    try {
      const page = await dayOf(manager);
      expect(page.day).toMatchObject({ payment_out_hidden: true, values: { payment_out: null } });
      expect(page.ops_payment_out).toBeNull();
      const from = localIso(Date.now() - 5 * 86_400_000).slice(0, 10);
      const hidden = await readPosRange(pool, { sessionId: manager.session, locationId: location, from, through: today });
      expect(hidden.pay_ok).toBe(false);
      expect(hidden.days.length).toBeGreaterThan(0);
      expect(hidden.days.every((d) => d.values === null || d.values.payment_out === null)).toBe(true);
      expect(posSalesReport(hidden, from, today).pay_ok).toBe(false);
      const full = await readPosRange(pool, { sessionId: owner.session, locationId: location, from, through: today });
      expect(full.pay_ok).toBe(true);
      expect(full.days.some((d) => d.values?.payment_out === 496400)).toBe(true);

      // Fixing without the figure, or with a forged one, keeps what is stored.
      const onDay = (who: Person) => readPosPage(pool, { sessionId: who.session, locationId: location, date: yesterday }).then((p) => p.day);
      const yesterdayDoc = await onDay(manager), docId = yesterdayDoc?.id ?? "", ownerView = await onDay(owner);
      expect(yesterdayDoc?.payment_out_hidden).toBe(true);
      const base = { ...(ownerView?.values as unknown as Record<string, unknown>) };
      const without = { ...base, discounts: 7 } as Record<string, unknown>; delete without.payment_out;
      const fixed = await fixPosDoc(pool, { sessionId: manager.session, locationId: location, docId, expectedVersion: yesterdayDoc?.version ?? 0, values: without as never });
      expect(fixed).toMatchObject({ payment_out_hidden: true, values: { payment_out: null, discounts: 7 } });
      const forged = await fixPosDoc(pool, { sessionId: manager.session, locationId: location, docId, expectedVersion: fixed.version, values: { ...without, payment_out: 1 } as never });
      expect(forged.values).toMatchObject({ payment_out: null });
      expect((await onDay(owner))?.values).toMatchObject({ payment_out: 496400, discounts: 7 });
      // The person who may see it must send it.
      await expect(fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId, expectedVersion: forged.version, values: without as never })).rejects.toMatchObject({ constraint: "pos_values" });
    } finally { await setManagerAccess(pool, { sessionId: owner.session, locationId: location, membershipId: manager.member, area: "pay", on: true }); }
  });
});

// Owner, 22 Nov 2026 (migration 175, FIN-04 and FIN-05): the operational report and the dashboard count a day report
// only when it is accepted (read, and "Looks right" or fixed by a manager), and a change to one marks reports out of date.
describe("The operational report and the dashboard use accepted POS day reports", () => {
  const state = async (date: string) => (await inspect.query<{ s: { doc_id?: string; receipt: string; review?: string; accepted?: boolean; values?: { total_sales: number } | null } }>(
    "SELECT bm.pos_day_state($1,$2,$3::date) AS s", [tenant, location, date])).rows[0]?.s;
  const reportDay = async (date: string) => (await inspect.query<{ pos: Record<string, unknown>; refs: { kind: string }[] }>(
    "SELECT r->'pos' AS pos, r->'inputs' AS refs FROM (SELECT bm.reporting_day(NULL, NULL, $2::uuid, $3::date, jsonb_build_object('tenant_id', $1::text, 'payroll', false, 'sales', true)) r) z",
    [tenant, location, date])).rows[0];

  it("an accepted day report counts with its total; a missing one is missing", async () => {
    const accepted = await state(today);
    expect(accepted).toMatchObject({ receipt: "received", accepted: true });
    expect(accepted?.review === "saved" || accepted?.review === "fixed").toBe(true);
    expect(accepted?.values?.total_sales).toBe(1571882);
    const day = await reportDay(today);
    expect(day?.pos).toMatchObject({ receipt: "received", sales_state: "recorded", gross: { currency: "USD", minor_units: "1571882" }, void: null });
    expect(day?.refs.some((ref) => ref.kind === "pos_doc")).toBe(true);
    expect(await state("2020-01-01")).toEqual({ receipt: "missing" });
    expect((await reportDay("2020-01-01"))?.pos).toMatchObject({ receipt: "missing", sales_state: "missing", gross: null });
  });

  it("a report that is flagged, unchecked or still being read has no figure in the report", async () => {
    const doc = (await inspect.query<{ id: string }>("SELECT id FROM bm.pos_docs WHERE tenant_id = $1 AND location_id = $2 AND kind = 'day' AND is_current AND business_date = $3", [tenant, location, today])).rows[0]?.id ?? "";
    const was = (await inspect.query<{ review: string }>("SELECT review FROM bm.pos_docs WHERE tenant_id = $1 AND id = $2", [tenant, doc])).rows[0]?.review ?? "saved";
    try {
      for (const review of ["flagged", "open"]) {
        await inspect.query("UPDATE bm.pos_docs SET review = $3 WHERE tenant_id = $1 AND id = $2", [tenant, doc, review]);
        expect(await state(today)).toMatchObject({ receipt: "received", review, accepted: false, values: null });
        expect((await reportDay(today))?.pos).toMatchObject({ receipt: "received", review, sales_state: "not_accepted", gross: null });
      }
    } finally { await inspect.query("UPDATE bm.pos_docs SET review = $3 WHERE tenant_id = $1 AND id = $2", [tenant, doc, was]); }
  });

  it("a change to a day report marks the operational reports for that day out of date", async () => {
    const series = randomUUID();
    await inspect.query(
      "INSERT INTO bm.reporting_series (tenant_id, id, actor_id, session_id, command, scope) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)",
      [tenant, series, owner.user, owner.session, JSON.stringify({ location_ids: [location], from_date: today, through_date: today, test: "fin-04" }),
        JSON.stringify({ tenant_id: tenant, [location]: { sales: true, payroll: false } })]);
    const dirty = async () => Number((await inspect.query<{ n: string }>("SELECT count(*) AS n FROM bm.reporting_dirty WHERE tenant_id = $1 AND series_id = $2", [tenant, series])).rows[0]?.n);
    expect(await dirty()).toBe(0);
    await inspect.query("UPDATE bm.pos_docs SET version = version WHERE tenant_id = $1 AND location_id = $2 AND kind = 'day' AND is_current AND business_date = $3", [tenant, location, yesterday]);
    expect(await dirty()).toBe(0); // another day
    await inspect.query("UPDATE bm.pos_docs SET version = version WHERE tenant_id = $1 AND location_id = $2 AND kind = 'day' AND is_current AND business_date = $3", [tenant, location, today]);
    expect(await dirty()).toBe(1);
  });
});

describe("POS tills", () => {
  it("are off until an owner or manager switches them on and sets the registers", async () => {
    await expect(till(cashier, today, 1, 1, [await photo(cashier)])).rejects.toMatchObject({ constraint: "pos_till_off" });
    await expect(savePosSetup(pool, { sessionId: cashier.session, locationId: location, command: { expected_version: 0, till_on: true, alert_minor_units: 2000, registers: [] } }))
      .rejects.toMatchObject({ code: "BM404" });
    const setup = await savePosSetup(pool, { sessionId: manager.session, locationId: location, command: { expected_version: 0, till_on: true, alert_minor_units: 2000,
      registers: [{ shift_position: 1, register_no: 1, pos_number: "1", required: true }, { shift_position: 1, register_no: 2, pos_number: null, required: false }] } });
    expect(setup).toMatchObject({ till_on: true, alert_minor_units: 2000, version: 1 });
    expect(setup.registers).toHaveLength(2);
    expect((await readSetupChanges(pool, { sessionId: owner.session, locationId: location })).changes).toHaveProperty("pos_setup");
    await expect(savePosSetup(pool, { sessionId: owner.session, locationId: location, command: { expected_version: 0, till_on: false, alert_minor_units: null, registers: [] } }))
      .rejects.toMatchObject({ constraint: "pos_setup_version" });
  });

  it("an employee sends the tills of the shift they work; they see only their own", async () => {
    const page = await readPosPage(pool, { sessionId: cashier.session, locationId: location, date: today });
    expect(page).toMatchObject({ till_on: true, can_day: false, manage: false });
    expect(page.live_shift).toMatchObject({ position: 1, business_date: today });
    await expect(till(cashier, today, 1, 1, [], true)).rejects.toMatchObject({ constraint: "pos_register_required" });
    await expect(till(cashier, today, 1, 3, [await photo(cashier)])).rejects.toMatchObject({ constraint: "pos_register" });
    await expect(till(cashier, today, 2, 1, [await photo(cashier)])).rejects.toMatchObject({ constraint: "pos_not_your_shift" });
    const first = await till(cashier, today, 1, 1, [await photo(cashier)]);
    await readAs(first.id, tillReading(-452));
    const unused = await till(cashier, today, 1, 2, [], true);
    expect(unused).toMatchObject({ state: "read", review: "saved", not_used: true, values: { total_sales: 0 } });
    // Another employee on the same shift sees that the registers are sent, not their numbers, and cannot replace them.
    const theirs = await readPosPage(pool, { sessionId: other.session, locationId: location, date: today });
    expect(theirs.tills).toHaveLength(2);
    expect(theirs.tills[0]).not.toHaveProperty("values");
    expect(theirs.my_tills).toHaveLength(0);
    await expect(till(other, today, 1, 1, [await photo(other)])).rejects.toMatchObject({ constraint: "pos_someone_else" });
    const mine = await readPosPage(pool, { sessionId: cashier.session, locationId: location, date: today });
    expect(mine.my_tills.map((t) => t.register_no).sort()).toEqual([1, 2]);
    expect(mine.my_tills.find((t) => t.register_no === 1)?.values).toMatchObject({ short_over: -452 });
  });

  it("a till short or over by more than the alert amount tells managers and the owner", async () => {
    await savePosSetup(pool, { sessionId: owner.session, locationId: location, command: { expected_version: 1, till_on: true, alert_minor_units: 2000,
      registers: [{ shift_position: 1, register_no: 1, pos_number: "1", required: true }, { shift_position: 1, register_no: 2, pos_number: null, required: false },
        { shift_position: 1, register_no: 3, pos_number: "3", required: false }] } });
    const small = await readPosPage(pool, { sessionId: cashier.session, locationId: location, date: today });
    const first = small.my_tills.find((t) => t.register_no === 1);
    if (first === undefined) throw new Error("till missing");
    await reviewPosDoc(pool, { sessionId: cashier.session, locationId: location, docId: first.id, action: "save", note: null, expectedVersion: first.version });
    expect(await inbox(manager, "pos_till_alert")).toBe(0);
    const big = await till(cashier, today, 1, 3, [await photo(cashier)]);
    await readAs(big.id, tillReading(-2410));
    const read = await readPosDoc(pool, { sessionId: cashier.session, locationId: location, docId: big.id });
    await reviewPosDoc(pool, { sessionId: cashier.session, locationId: location, docId: big.id, action: "save", note: null, expectedVersion: read.version });
    expect(await inbox(manager, "pos_till_alert")).toBe(1);
    expect(await inbox(owner, "pos_till_alert")).toBe(1);
    expect(await inbox(cashier, "pos_till_alert")).toBe(0);
    // A manager with Daily operations off is not told.
    await setManagerAccess(pool, { sessionId: owner.session, locationId: location, membershipId: manager.member, area: "operations", on: false });
    await expect(readPosPage(pool, { sessionId: manager.session, locationId: location, date: today })).resolves.toMatchObject({ manage: false });
    await setManagerAccess(pool, { sessionId: owner.session, locationId: location, membershipId: manager.member, area: "operations", on: true });
    // Managers see every till.
    const all = await readPosPage(pool, { sessionId: manager.session, locationId: location, date: today });
    expect(all.tills).toHaveLength(3);
    expect(all.tills.every((t) => "values" in t)).toBe(true);
  });

  it("owners change which grade a printed fuel name is", async () => {
    const setup = await savePosFuelNames(pool, { sessionId: owner.session, locationId: location, names: [{ printed: "PREM", grade: "diesel" }] });
    expect(setup.fuel_names).toContainEqual({ printed: "PREM", grade: "diesel" });
    expect((await readSetupChanges(pool, { sessionId: owner.session, locationId: location })).changes).toHaveProperty("pos_setup");
  });
});

describe("POS numbers on the dashboard and in reports", () => {
  const from = localIso(Date.now() - 10 * 86_400_000).slice(0, 10);
  it("gives managers every day report and till of a period, and an employee only their own tills", async () => {
    const all = await readPosRange(pool, { sessionId: manager.session, locationId: location, from, through: today });
    expect(all.manage).toBe(true);
    expect(all.days.map((d) => d.date)).toContain(today);
    expect(all.tills.length).toBeGreaterThanOrEqual(3);
    const mine = await readPosRange(pool, { sessionId: other.session, locationId: location, from, through: today });
    expect(mine).toMatchObject({ manage: false, days: [], tills: [] });
    await expect(readPosRange(pool, { sessionId: owner.session, locationId: location, from: "2025-01-01", through: today })).rejects.toMatchObject({ constraint: "pos_range" });
  });

  it("sums checked day reports and tills for a period; flagged ones wait for a fix", async () => {
    const range = await readPosRange(pool, { sessionId: owner.session, locationId: location, from, through: today });
    const sales = posSalesReport(range, from, today);
    // Today (saved), yesterday and five days ago (fixed) count; unread or wrong-paper reports do not.
    expect(sales).toMatchObject({ counted: 3, fixed: 2, totals: { total_sales: 3 * 1571882 } });
    expect(sales.grades.find((grade) => grade.grade === "Regular")?.gallons).toBeCloseTo(3375.268 * 2 + 150.5, 3);
    expect(sales.grades.find((grade) => grade.grade === "Mid-grade")?.gallons).toBeCloseTo(10.4, 3);
    const tills = posTillsReport(range, from, today);
    // Register 1 (short $4.52, saved) and register 3 (short $24.10, saved); register 2 was not used.
    expect(tills).toMatchObject({ counted: 2, short_cents: 452 + 2410, over_cents: 0, net_cents: -(452 + 2410) });
    expect(tills.people).toEqual([{ person: "Moataz", tills: 2, short_cents: 2862, over_cents: 0 }]);
  });

  it("fills the dashboard: sales dollars, tills in over / short, and what needs the owner", async () => {
    const chart = await salesChart(pool, { sessionId: owner.session, locationIds: [location], grain: "day", anchor: today, compare: false });
    const bucket = chart.series[0]?.buckets.find((item) => item.key === today);
    expect(bucket).toMatchObject({ total_cents: 1571882, inside_cents: 196010, gas_cents: 1371680 });
    const view = await landingLocation(pool, { sessionId: owner.session, locationId: location, date: localIso(Date.now() + 86_400_000).slice(0, 10), owner: true, advances: null });
    expect(view.entries.find((entry) => entry.key === "pos")).toMatchObject({ state: "done", detail: "Saved" });
    // Over / short shows the day before today; the tills of an earlier day are shown as POS till rows.
    await inspect.query("UPDATE bm.pos_docs SET business_date = $3 WHERE tenant_id = $1 AND location_id = $2 AND kind = 'till' AND register_no = 3", [tenant, location, yesterday]);
    const before = await landingLocation(pool, { sessionId: owner.session, locationId: location, date: yesterday, owner: true, advances: null });
    expect(before.money?.rows.filter((row) => row.key.startsWith("pos_till:"))).toEqual([expect.objectContaining({ label: "POS till · Shift 1 · Reg 3 · Moataz", diff_cents: -2410 })]);
    expect(before.needs.find((need) => need.key.startsWith("pos_till_alert_"))).toMatchObject({ label: expect.stringContaining("short $24.10") });
    expect(view.needs.some((need) => need.key === "pos_missing")).toBe(true);
  });
});

// Station fixes batch 2 (23 Nov 2026, migration 178; audit FIN-05): a rescan of an accepted report waits for review.
describe("A new scan of an accepted POS report waits for review", () => {
  const date = localIso(Date.now() - 2 * 86_400_000).slice(0, 10);
  const state = async () => (await inspect.query<{ s: { doc_id?: string; accepted?: boolean; values?: { total_sales: number } | null } }>(
    "SELECT bm.pos_day_state($1,$2,$3::date) AS s", [tenant, location, date])).rows[0]?.s;
  const reading = (total: number): PosReading => ({ ...dayReading, paper_date: date, values: { ...(dayReading.values as Record<string, unknown>), total_sales: total } } as PosReading);
  let accepted = "";

  it("keeps the accepted numbers in every report until a manager or the owner uses the new scan", async () => {
    const first = await day(manager, date, [await photo(manager)]);
    await readAs(first.id, reading(1571882));
    await reviewPosDoc(pool, { sessionId: manager.session, locationId: location, docId: first.id, action: "save", note: null, expectedVersion: 2 });
    accepted = first.id;
    expect(await state()).toMatchObject({ doc_id: first.id, accepted: true, values: { total_sales: 1571882 } });

    const before = await inbox(owner, "pos_rescan");
    const next = await day(manager, date, [await photo(manager)]);
    expect(next).toMatchObject({ candidate: "pending", current: false });
    expect(await inbox(owner, "pos_rescan")).toBe(before + 1);
    // While it is read and waiting, the accepted report still counts.
    expect(await state()).toMatchObject({ doc_id: first.id, accepted: true });
    await readAs(next.id, reading(1575157));
    expect(await state()).toMatchObject({ doc_id: first.id, values: { total_sales: 1571882 } });
    const ownerPage = await readPosPage(pool, { sessionId: owner.session, locationId: location, date });
    expect(ownerPage.day_pending).toMatchObject({ id: next.id, state: "read", values: { total_sales: 1575157 } });
    expect(ownerPage.waiting.some((item) => item.id === next.id && item.kind === "day" && item.business_date === date)).toBe(true);
    // Codex DASH-02 (PR 3): Home's "Needs you" lists the waiting scan.
    const home = await landingLocation(pool, { sessionId: owner.session, locationId: location, date: today, owner: true, advances: null });
    expect(home.needs.find((need) => need.key === `pos_rescan_${next.id}`)).toMatchObject({ tone: "decision", label: expect.stringContaining("New scan of the day report") });

    const pending = await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: next.id });
    const used = await decidePosDoc(pool, { sessionId: owner.session, locationId: location, docId: next.id, action: "use", note: null, expectedVersion: pending.version });
    expect(used).toMatchObject({ candidate: "used", current: true, review: "saved", decided_by: "Olivia Owner" });
    expect(await state()).toMatchObject({ doc_id: next.id, accepted: true, values: { total_sales: 1575157 } });
    expect((await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: first.id })).current).toBe(false);
    // Once chosen, the notice is no longer shown.
    const shown = await inspect.query<{ ok: boolean }>("SELECT bm.notification_allowed(n) AS ok FROM bm.notification_inbox n WHERE n.tenant_id=$1 AND n.kind='pos_rescan' AND n.target_id=$2",
      [tenant, next.id]);
    expect(shown.rows.every((row) => !row.ok)).toBe(true);
    accepted = next.id;
    // Once chosen, it leaves "Needs you".
    const after = await landingLocation(pool, { sessionId: owner.session, locationId: location, date: today, owner: true, advances: null });
    expect(after.needs.some((need) => need.key === `pos_rescan_${next.id}`)).toBe(false);
  });

  it("a newer upload replaces a scan still waiting; fixing a waiting scan uses it; an unread scan cannot be used as read", async () => {
    const one = await day(manager, date, [await photo(manager)]);
    const two = await day(owner, date, [await photo(owner)]);
    expect((await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: one.id })).candidate).toBe("replaced");
    await readAs(two.id, "fail"); await readAs(two.id, "fail"); await readAs(two.id, "fail");
    const unread = await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: two.id });
    expect(unread).toMatchObject({ state: "unreadable", candidate: "pending" });
    await expect(decidePosDoc(pool, { sessionId: owner.session, locationId: location, docId: two.id, action: "use", note: null, expectedVersion: unread.version }))
      .rejects.toMatchObject({ constraint: "pos_not_read" });
    expect(await state()).toMatchObject({ doc_id: accepted, values: { total_sales: 1575157 } });
    const fixed = await fixPosDoc(pool, { sessionId: manager.session, locationId: location, docId: two.id, expectedVersion: unread.version, note: "Typed from the paper",
      values: { ...(dayReading.values as Record<string, unknown>), total_sales: 1580000, fuel_sales: 1379798 } as never });
    expect(fixed).toMatchObject({ candidate: "used", current: true, review: "fixed", accepted: true, state: "unreadable" });
    expect(await state()).toMatchObject({ doc_id: two.id, values: { total_sales: 1580000 } });
    // Every scan is kept: the two used before, the replaced one and the one in use now.
    const history = await inspect.query<{ id: string; candidate: string | null; is_current: boolean }>(
      "SELECT id, candidate, is_current FROM bm.pos_docs WHERE tenant_id=$1 AND id = ANY($2::uuid[]) ORDER BY submitted_at", [tenant, [accepted, one.id, two.id]]);
    expect(history.rows.map((row) => [row.candidate, row.is_current])).toEqual([["used", false], ["replaced", false], ["used", true]]);
  });

  it("a report not accepted yet is still replaced at once", async () => {
    const fresh = localIso(Date.now() - 3 * 86_400_000).slice(0, 10);
    const a = await day(manager, fresh, [await photo(manager)]);
    const b = await day(manager, fresh, [await photo(manager)]);
    expect(b).toMatchObject({ current: true, candidate: null });
    expect((await readPosDoc(pool, { sessionId: manager.session, locationId: location, docId: a.id })).current).toBe(false);
  });

  it("a till: its employee sends a new scan of a saved till; the manager sees it waiting beside the one in use", async () => {
    const before = (await readPosPage(pool, { sessionId: cashier.session, locationId: location, date: today })).my_tills.find((t) => t.register_no === 2);
    expect(before).toMatchObject({ not_used: true, review: "saved" });
    await expect(till(other, today, 1, 2, [await photo(other)])).rejects.toMatchObject({ constraint: "pos_someone_else" });
    const rescan = await till(cashier, today, 1, 2, [await photo(cashier)]);
    expect(rescan).toMatchObject({ candidate: "pending", current: false });
    const managerPage = await readPosPage(pool, { sessionId: manager.session, locationId: location, date: today });
    expect(managerPage.tills.find((t) => t.register_no === 2)).toMatchObject({ id: before?.id, current: true });
    expect(managerPage.tills_pending.map((t) => t.id)).toEqual([rescan.id]);
    expect((await readPosPage(pool, { sessionId: other.session, locationId: location, date: today })).tills_pending).toEqual([]);
    await readAs(rescan.id, tillReading(0));
    const read = await readPosDoc(pool, { sessionId: manager.session, locationId: location, docId: rescan.id });
    await decidePosDoc(pool, { sessionId: manager.session, locationId: location, docId: rescan.id, action: "use", note: null, expectedVersion: read.version });
    const after = (await readPosPage(pool, { sessionId: cashier.session, locationId: location, date: today })).my_tills.find((t) => t.register_no === 2);
    expect(after).toMatchObject({ id: rescan.id, not_used: false, review: "saved" });
  });

  // Codex DASH-03 (PR 3): a flagged till waits for a fix and never moves Over / short.
  it("a flagged till is left out of Over / short and is listed for a fix; accepted tills count", async () => {
    const date = localIso(Date.now() - 2 * 86_400_000).slice(0, 10);
    const sent = await till(manager, date, 1, 1, [await photo(manager)]);
    await readAs(sent.id, tillReading(-9900));
    const read = await readPosDoc(pool, { sessionId: manager.session, locationId: location, docId: sent.id });
    await reviewPosDoc(pool, { sessionId: manager.session, locationId: location, docId: sent.id, action: "flag", note: "Count again", expectedVersion: read.version });
    const range = await readPosRange(pool, { sessionId: owner.session, locationId: location, from: date, through: date });
    expect(range.tills.find((item) => item.id === sent.id)).toMatchObject({ review: "flagged", accepted: false });
    const home = await landingLocation(pool, { sessionId: owner.session, locationId: location, date, owner: true, advances: null });
    expect(home.money?.rows.some((row) => row.key === `pos_till:${sent.id}`)).toBe(false);
    expect(home.needs.find((need) => need.key === `pos_till_flag_${sent.id}`)).toBeDefined();
    const flagged = await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id });
    await fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id, expectedVersion: flagged.version, note: null,
      values: { ...(tillReading(-1200).values as Record<string, unknown>) } as never });
    const fixedHome = await landingLocation(pool, { sessionId: owner.session, locationId: location, date, owner: true, advances: null });
    expect(fixedHome.money?.rows.find((row) => row.key === `pos_till:${sent.id}`)).toMatchObject({ diff_cents: -1200 });
  });
});

// Post-#240 audit CP09 (migration 220): photos of POS reports sent the current way are in Documents, under POS on the
// report's business day, for the people who may see them.
describe("POS report photos in Documents", () => {
  it("lists and opens a new POS day report's photo under POS on its day", async () => {
    const date = localIso(Date.now() - 3 * 86_400_000).slice(0, 10);
    const shot = await photo(manager);
    await day(manager, date, [shot]);
    const [y, m, d] = date.split("-").map(Number);
    const sections = (await listOperationsPhotos(pool, { sessionId: owner.session, locationId: location, path: "" })).items as { key: string; count: number }[];
    expect(sections.find((s) => s.key === "pos")?.count ?? 0).toBeGreaterThan(0);
    const listed = await listOperationsPhotos(pool, { sessionId: owner.session, locationId: location, path: `pos/${y}/${m}/${d}` });
    expect(JSON.stringify(listed)).toContain(shot);
    expect(await readOperationsPhoto(pool, { sessionId: owner.session, locationId: location, evidenceId: shot })).toMatchObject({ object_id: shot });
    // An employee who did not add it does not see it.
    expect(JSON.stringify(await listOperationsPhotos(pool, { sessionId: other.session, locationId: location, path: `pos/${y}/${m}/${d}` }).catch(() => ({})))).not.toContain(shot);
  });
});
