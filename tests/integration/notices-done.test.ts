import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, claimPosReading, commitEntryPhotoContent, createDatabasePool, createScheduleVersion,
  createTenantFoundation, failPosReading, fixPosDoc, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readPosDoc,
  listNotificationPage, listPersonalNotifications, markNotifications, personalNotification, decidePosDoc, scheduleOneVoidSummary, reviewPosDoc, settlePosReading, startEntryPhotoIntake, submitPosDoc,
  type PosReading
} from "@bm/database";

// Owner, 23 Nov 2026 (Codex NTF-01, NTF-02; migration 182): notices that ask for work show Done once it is done.
// Built on the "My work" fixtures. Owner, 23 Nov 2026: "My work" — what each person still owes on their own shifts (migration 180, Codex DASH-01).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), workerPool = createDatabasePool(workerUrl);
const tenant = randomUUID(), location = randomUUID();
interface Person { readonly user: string; readonly member: string; readonly relation: string; readonly session: string }
let owner: Person, manager: Person, closer: Person, cashier: Person;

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
beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: randomUUID(), locationId: location, tenantName: "Synthetic notices", legalEntityName: "Synthetic entity",
    locationName: "Notices station", locationType: "gas_station", timezone: zoneName, currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `mw-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  const ownerMember = await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = { user: ownerUser, member: ownerMember, relation: "", session: await session(ownerUser) };
  manager = await person("Mona", "manager");
  closer = await person("Sam", "employee");
  cashier = await person("Moataz", "employee");
  await publish([{ who: closer, duties: ["pos_report", "pnc_report"] }, { who: cashier, duties: [] }, { who: manager, duties: [] }]);
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

const page = (who: Person, filter: "all" | "unread" | "action") => listNotificationPage(pool, { sessionId: who.session, limit: 50, filter });
const find = async (who: Person, kind: string, filter: "all" | "unread" | "action" = "all") => (await page(who, filter)).items.filter((n) => n.kind === kind);

describe("Notices: done, filters, mark all", () => {
  it("a flagged POS report's notice shows Done once it is fixed, and leaves Unread and Needs action", async () => {
    const sent = await day(closer, today, [await photo(closer)]);
    await readAs(sent.id, dayReading);
    const read = await readPosDoc(pool, { sessionId: closer.session, locationId: location, docId: sent.id });
    const flagged = await reviewPosDoc(pool, { sessionId: closer.session, locationId: location, docId: sent.id, action: "flag", note: "Taxes look wrong", expectedVersion: read.version });
    const [notice] = await find(owner, "pos_flag");
    expect(notice).toMatchObject({ done: false, action: true, read: false });
    expect((await find(owner, "pos_flag", "action")).map((n) => n.id)).toEqual([notice?.id]);
    const before = await page(owner, "all");
    expect(before.action_count).toBeGreaterThanOrEqual(1);
    await fixPosDoc(pool, { sessionId: owner.session, locationId: location, docId: sent.id, values: dayReading.values as NonNullable<PosReading["values"]>, expectedVersion: flagged.version });
    // Still in history, now Done; no longer unread or waiting, and not pushed or emailed.
    expect((await find(owner, "pos_flag")).map((n) => [n.id, n.done])).toEqual([[notice?.id, true]]);
    expect(await find(owner, "pos_flag", "unread")).toEqual([]);
    expect(await find(owner, "pos_flag", "action")).toEqual([]);
    const after = await page(owner, "all");
    expect(after.unread_count).toBe(before.unread_count - 1);
    expect(after.action_count).toBe(before.action_count - 1);
    expect((await listPersonalNotifications(pool, { sessionId: owner.session, limit: 50 })).unread_count).toBe(after.unread_count);
    const detail = await personalNotification(pool, { sessionId: owner.session, id: String(notice?.id) }) as Record<string, unknown>;
    expect(detail).toMatchObject({ done: true, action: true });
    // A new scan waiting for review is Done once a manager decides.
    const rescan = await day(closer, today, [await photo(closer)]);
    await readAs(rescan.id, dayReading);
    const [waiting] = await find(owner, "pos_rescan");
    expect(waiting).toMatchObject({ done: false, action: true });
    const pending = await readPosDoc(pool, { sessionId: owner.session, locationId: location, docId: rescan.id });
    await decidePosDoc(pool, { sessionId: owner.session, locationId: location, docId: rescan.id, action: "keep", note: null, expectedVersion: pending.version });
    expect((await find(owner, "pos_rescan"))[0]?.done).toBe(true);
  });

  it("marks every unread notice read in one go, saves when, and Undo marks the same ones unread", async () => {
    const before = await page(owner, "all"), unreadIds = before.items.filter((n) => !n.read).map((n) => n.id);
    // Done notices that were never opened are marked read too.
    expect(unreadIds.length).toBeGreaterThan(0);
    const marked = await markNotifications(pool, { sessionId: owner.session, read: true, upTo: before.snapshot });
    expect([...marked.ids].sort()).toEqual([...unreadIds].sort());
    expect((await page(owner, "all")).items.every((n) => n.read)).toBe(true);
    expect(await page(owner, "unread")).toMatchObject({ items: [] });
    const times = await inspect.query<{ n: number }>("SELECT count(*)::integer n FROM bm.notification_inbox WHERE tenant_id=$1 AND id = ANY($2::uuid[]) AND read AND read_at IS NOT NULL", [tenant, [...marked.ids]]);
    expect(times.rows[0]?.n).toBe(marked.ids.length);
    const undone = await markNotifications(pool, { sessionId: owner.session, read: false, ids: marked.ids });
    expect([...undone.ids].sort()).toEqual([...marked.ids].sort());
    expect((await page(owner, "all")).items.filter((n) => !n.read).map((n) => n.id).sort()).toEqual([...unreadIds].sort());
    // Someone else's notices can't be marked.
    expect((await markNotifications(pool, { sessionId: manager.session, read: true, ids: marked.ids })).ids).toEqual([]);
  });

  it("makes no daily Void summary for a store on the new POS reports", async () => {
    // The scheduler skips a day with no old POS report at a store on the new POS reports; earlier summaries stay.
    const scheduler = (await inspect.query<{ d: string }>("SELECT pg_get_functiondef('bm.notification_schedule_void()'::regprocedure) d")).rows[0]?.d ?? "";
    expect(scheduler).toContain("IF r.id IS NULL AND bm.notification_void_on_new_pos(day.tenant_id,day.location_id) THEN");
    const onNew = async (loc: string) => (await inspect.query<{ v: boolean }>("SELECT bm.notification_void_on_new_pos($1,$2) v", [tenant, loc])).rows[0]?.v;
    expect(await onNew(location)).toBe(true);
    expect(await onNew(randomUUID())).toBe(false);
    // And end to end, when the worker reaches this day (queued as the oldest so it goes first).
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      const d = (await c.query<{ id: string }>("SELECT id FROM bm.operations_business_day_for_date($1,$2,$3::date,true)", [tenant, location, yesterday])).rows[0];
      await c.query("INSERT INTO bm.notification_void_dirty VALUES($1,$2,'2000-01-01T00:00:00Z') ON CONFLICT DO NOTHING", [tenant, d?.id]);
      await c.query("COMMIT");
      const queued = async () => (await inspect.query("SELECT 1 FROM bm.notification_void_dirty WHERE tenant_id=$1 AND business_day_id=$2", [tenant, d?.id])).rows.length > 0;
      for (let i = 0; i < 50 && await queued(); i += 1) await scheduleOneVoidSummary(workerPool);
      expect((await inspect.query("SELECT 1 FROM bm.notification_void_summaries WHERE tenant_id=$1", [tenant])).rows).toEqual([]);
    } finally { c.release(); }
  });

});

// Post-#209 audit (migration 200).
describe("Notices: Undo and long finished runs", () => {
  it("Undo leaves a notice opened in another tab after mark all read (UXN-07)", async () => {
    const before = await page(owner, "all");
    await markNotifications(pool, { sessionId: owner.session, read: false, ids: before.items.map((n) => n.id) });
    const marked = await markNotifications(pool, { sessionId: owner.session, read: true, upTo: (await page(owner, "all")).snapshot });
    expect(marked.ids.length).toBeGreaterThan(1);
    expect(marked.read_at).not.toBeNull();
    // Another tab opens one of them afterwards.
    const opened = marked.ids[0] ?? "";
    await new Promise((done) => setTimeout(done, 5));
    await personalNotification(pool, { sessionId: owner.session, id: opened, read: true });
    const undone = await markNotifications(pool, { sessionId: owner.session, read: false, ids: marked.ids, readAt: marked.read_at });
    expect(undone.ids).not.toContain(opened);
    expect(undone.ids.length).toBe(marked.ids.length - 1);
  });
  it("Unread still leads on to an older live notice behind 500 finished ones (UXN-02)", async () => {
    await markNotifications(pool, { sessionId: owner.session, read: true, upTo: (await page(owner, "all")).snapshot });
    const top = Number((await inspect.query<{ s: string }>("SELECT COALESCE(max(sequence),0)::text s FROM bm.notification_inbox WHERE tenant_id=$1 AND recipient_id=$2", [tenant, owner.member])).rows[0]?.s);
    const insert = (sequence: number, kind: string) => inspect.query(`INSERT INTO bm.notification_inbox (tenant_id, sequence, recipient_id, location_id, source_key, kind, target_type, target_id, actor)
      VALUES ($1,$2,$3,$4,$5,$6,'pnc_receipt',gen_random_uuid(),'{"kind":"system"}'::jsonb)`, [tenant, sequence, owner.member, location, `uxn02:${randomUUID()}`, kind]);
    // One older live, unread notice; then 500 newer unread ones whose work is finished (their receipt no longer exists).
    await insert(top + 1, "correction");
    for (let i = 0; i < 500; i++) await insert(top + 2 + i, "pnc_issue");
    let first = await page(owner, "unread");
    const seen = [...first.items];
    for (let hops = 0; hops < 5 && first.next_id !== null && !seen.some((n) => n.kind === "correction"); hops++) {
      first = await listNotificationPage(pool, { sessionId: owner.session, afterId: first.next_id ?? undefined, snapshot: first.snapshot, filter: "unread" });
      seen.push(...first.items);
    }
    expect(seen.some((n) => n.kind === "correction")).toBe(true);
  });
});
