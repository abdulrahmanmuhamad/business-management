import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeMonthAgain, createDatabasePool, createTenantFoundation, inviteAccountant, listMonthCopies, processOneMonthCopy, provisionIdentity,
  provisionTenantPrimaryOwner, readFuelLedger, retryMonthCopy, readMonthChanges, readMonthCopy, readMonthsOverview, redeemEnrollmentInvitation, reopenMonth,
  saveFuelLedgerDay, saveFuelLedgerSettings, setFuelLedgerStart, startMonthClosing, withWorkerTransaction
} from "@bm/database";

// Audit FIN-D (interim), owner decisions 27 Nov 2026: each close keeps a frozen, numbered copy of the month (migration 194).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), worker = createDatabasePool(workerUrl);
const tenant = randomUUID(), llc = randomUUID(), station = randomUUID();
let owner = "", ownerOtp = "", accountant = "", today = "", month = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });

async function session(userId: string, method: "passkey" | "email_otp", selected: string | null = tenant): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$4,statement_timestamp(),$5)`, [id, userId, randomUUID().replaceAll("-", ""), method, selected]);
  return id;
}
async function code(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return (caught as { code?: string }).code; }
  return undefined;
}
async function asExecutor(sql: string, values: unknown[]) {
  const c = await inspect.connect();
  try { await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); const r = await c.query(sql, values); await c.query("COMMIT"); return r; }
  catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}
async function drain(): Promise<string[]> {
  const seen: string[] = [];
  for (let i = 0; i < 50; i += 1) { const r = await processOneMonthCopy(worker); if (r.status === "idle") break; seen.push(r.status); }
  return seen;
}
const monthOf = (offset: number) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
const sold = (sessionId: string, value: number) => saveFuelLedgerDay(pool, { sessionId, locationId: station, businessDate: month, entries: [{ product: "regular", field: "sold", value }] });
const copies = () => inspect.query<{ version: number; profile: string; status: string; sha256: string; frozen_at: Date }>(
  "SELECT version, profile, status, sha256, frozen_at FROM bm.month_copies WHERE tenant_id = $1 AND month = $2 ORDER BY version, profile", [tenant, month]);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: station, tenantName: "Synthetic month copies", legalEntityName: "LLC [copies]",
    locationName: "Liberty [copies]", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerUser = await provisionIdentity(pool, { email: `copy-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser, "passkey"); ownerOtp = await session(ownerUser, "email_otp");
  today = (await readFuelLedger(pool, { sessionId: owner, locationId: station, throughDate: "2026-01-01" })).today;
  month = monthOf(-2);
  await saveFuelLedgerSettings(pool, { sessionId: owner, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: "split", capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId: owner, locationId: station, starts: (["regular", "premium"] as const).map(product => ({ product, start_date: monthOf(-3), opening: 5000 })) });
  await sold(owner, 100);
  const to = `copy-acct-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: owner, email: to, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [llc], locations: [], areas: ["sales", "fuel"], show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to]);
  accountant = await session(user.rows[0]?.id ?? "", "email_otp", null);
  await redeemEnrollmentInvitation(pool, accountant, invited.secret, randomUUID());
  // The station sends POS day reports: one for the 1st, so the other days of the month count as missing.
  const membership = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id = $1 AND user_id = $2", [tenant, ownerUser])).rows[0]?.id;
  await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
    VALUES ($1,$2,'day',$3,$4,$5,'read',$6,'saved')`, [tenant, station, month, ownerUser, membership,
    JSON.stringify({ total_sales: 1500, fuel_sales: 1000, merch_sales: 400, taxes: 100, discounts: 0, payment_out: 0, grades: [] })]);
  await startMonthClosing(pool, owner);
  // As if closing had started earlier and copies were already being kept: older months close and get a copy.
  await asExecutor("UPDATE bm.month_close_settings SET starts_with = $1::date, started_at = '2020-01-01' WHERE tenant_id = $2", [monthOf(-3), tenant]);
  await asExecutor("UPDATE bm.month_copy_start SET starts_at = '2020-01-01'", []);
});

describe("frozen copies of closed months", () => {
  it("keeps one copy per view when a month closes: the owner's, and the accountant's", async () => {
    expect(await drain()).toContain("saved");
    const rows = (await copies()).rows;
    expect(rows.map(r => [r.version, r.profile, r.status])).toEqual([
      [1, "cash,fuel,lottery_ebt,pay,payouts,receipts,sales+rates", "frozen"], [1, "fuel,sales", "frozen"]]);
    expect(await drain()).toEqual([]);
  });

  it("the owner gets every file, as closed, marked provisional with what was missing", async () => {
    const list = await listMonthCopies(pool, ownerOtp, station, month);
    expect(list.items).toHaveLength(1);
    const copy = await readMonthCopy(pool, ownerOtp, station, month, 1);
    expect(copy).toMatchObject({ version: 1, accountant: false, intact: true, provisional: true, location: { id: station } });
    expect(Object.keys(copy.files).sort()).toEqual(["cash", "fuel", "lottery", "pay", "payouts", "sales", "summary"]);
    expect(copy.missing.pos_days?.length).toBeGreaterThan(20);
    const overview = await readMonthsOverview(pool, ownerOtp);
    expect(overview.months.find(m => m.month === month)?.cells[0]?.provisional).toBe(true);
    const versions = (await readMonthChanges(pool, ownerOtp, station, month)).versions ?? [];
    expect(versions[0]?.copy).toMatchObject({ provisional: true });
  });

  it("the accountant gets only the files of his own view", async () => {
    const copy = await readMonthCopy(pool, accountant, station, month, 1);
    expect(copy.accountant).toBe(true);
    expect(Object.keys(copy.files).sort()).toEqual(["fuel", "sales", "summary"]);
    expect(await code(readMonthCopy(pool, accountant, station, month, 2))).toBe("BM404");
    expect(await code(readMonthCopy(pool, accountant, randomUUID(), month, 1))).toBe("BM403");
  });

  it("a kept copy can never change or be removed", async () => {
    expect(await code(asExecutor("UPDATE bm.month_copies SET provisional = false WHERE tenant_id = $1", [tenant]))).toBe("BM409");
    expect(await code(asExecutor("DELETE FROM bm.month_copies WHERE tenant_id = $1", [tenant]))).toBe("BM409");
  });

  it("the app cannot take copies or read as a copy", async () => {
    expect(await code(pool.query("SELECT bm.month_copy_claim()"))).toBe("42501");
    const id = (await inspect.query<{ id: string }>("SELECT id FROM bm.month_copies WHERE tenant_id = $1 LIMIT 1", [tenant])).rows[0]?.id;
    expect(await code(pool.query("SELECT bm.accountant_summary($1::uuid, $2, $3::date, $3::date)", [id, `loc:${station}`, month]))).toBeDefined();
  });

  it("reopening and closing again keeps a new version; version 1 stays exactly as it closed", async () => {
    const before = (await copies()).rows.filter(r => r.version === 1);
    const opened = await reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Fix the regular sold gallons", managersMayFix: false });
    expect(await drain()).toEqual([]);
    await sold(owner, 140);
    await closeMonthAgain(pool, owner, opened.reopened[0]?.id ?? "");
    expect(await drain()).toEqual(["saved", "saved"]);
    const rows = (await copies()).rows;
    expect(rows.filter(r => r.version === 1)).toEqual(before);
    const v2 = rows.find(r => r.version === 2 && r.profile.endsWith("+rates"));
    expect(v2?.sha256).not.toBe(before.find(r => r.profile.endsWith("+rates"))?.sha256);
    expect((await listMonthCopies(pool, ownerOtp, station, month)).items.map(i => i.version)).toEqual([1, 2]);
  });

  // Plan R11 (migration 205): a month that closed before copies were kept gets a baseline captured now, clearly
  // labelled; copies made at close stay "as_closed".
  it("a month closed before copies were kept gets a copy labelled as captured later", async () => {
    const earlier = monthOf(-4);
    await asExecutor("UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2", [earlier, tenant]);
    await asExecutor("UPDATE bm.month_copy_start SET starts_at = statement_timestamp()", []);
    expect(await drain()).toEqual(["saved", "saved"]);
    const kept = await inspect.query<{ month: string; version: number; provenance: string }>(
      "SELECT to_char(month, 'YYYY-MM-DD') AS month, version, provenance FROM bm.month_copies WHERE tenant_id = $1 ORDER BY month, version, profile", [tenant]);
    expect(kept.rows.filter(r => r.month === earlier).map(r => [r.version, r.provenance])).toEqual([[1, "captured_later"], [1, "captured_later"]]);
    expect(kept.rows.filter(r => r.month !== earlier).every(r => r.provenance === "as_closed")).toBe(true);
    expect((await listMonthCopies(pool, ownerOtp, station, earlier)).items.map(i => [i.version, i.provenance])).toEqual([[1, "captured_later"]]);
    expect(await readMonthCopy(pool, accountant, station, earlier, 1)).toMatchObject({ provenance: "captured_later", intact: true });
    expect((await readMonthCopy(pool, ownerOtp, station, month, 1)).provenance).toBe("as_closed");
    expect(((await readMonthChanges(pool, ownerOtp, station, earlier)).versions ?? [])[0]?.copy).toMatchObject({ provenance: "captured_later" });
    expect(await drain()).toEqual([]);
    await asExecutor("UPDATE bm.month_copy_start SET starts_at = '2020-01-01'", []);
  });

  // Post-#227 audit F02 (migration 209): reopening waits until the closed version is kept, so a version can no longer
  // disappear when the month is reopened before the worker saved its copy.
  it("a month closed again cannot be reopened until that version is kept, even mid-copy, and both versions stay", async () => {
    expect(await drain()).toEqual([]);
    const kept = async () => (await copies()).rows.filter(r => r.status === "frozen");
    const first = await reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Fix the sold gallons", managersMayFix: false });
    await sold(owner, 333);
    await closeMonthAgain(pool, owner, first.reopened[0]?.id ?? "");
    const version = Math.max(...(await kept()).map(r => r.version)) + 1;
    const before = (await kept()).map(r => [r.version, r.profile, r.sha256]);
    // Closed again, copy not saved yet: reopening is refused and nothing is recorded.
    const reopenings = async () => (await inspect.query<{ n: number }>("SELECT count(*)::int AS n FROM bm.month_reopenings WHERE tenant_id = $1 AND month = $2", [tenant, month])).rows[0]?.n;
    const count = await reopenings();
    await expect(reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Again", managersMayFix: false }))
      .rejects.toMatchObject({ constraint: "month_copy_pending" });
    expect(await reopenings()).toBe(count);
    // The worker has claimed the copy but not saved it (or it crashed): still refused.
    const claim = await withWorkerTransaction(worker, async (client) => (await client.query<{ v: { id: string } | null }>("SELECT bm.month_copy_claim() AS v")).rows[0]?.v);
    expect(claim).toBeTruthy();
    await expect(reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Again", managersMayFix: false }))
      .rejects.toMatchObject({ constraint: "month_copy_pending" });
    // Its lease runs out; the next pass copies the version again and saves it.
    await asExecutor("UPDATE bm.month_copies SET lease_until = clock_timestamp() - interval '1 second' WHERE tenant_id = $1 AND status = 'building'", [tenant]);
    expect((await drain()).every(status => status === "saved")).toBe(true);
    const after = await kept();
    // Every profile the earlier version had (the owner's copy and the accountant's view) is kept for the new one.
    expect(after.filter(r => r.version === version).map(r => r.profile)).toEqual(after.filter(r => r.version === version - 1).map(r => r.profile));
    expect(after.filter(r => r.version === version).length).toBeGreaterThanOrEqual(2);
    // The earlier versions are untouched; the new one has its own numbers.
    expect(after.filter(r => r.version < version).map(r => [r.version, r.profile, r.sha256])).toEqual(before);
    const ours = await readMonthCopy(pool, owner, station, month, version), previous = await readMonthCopy(pool, owner, station, month, version - 1);
    expect(ours.intact && previous.intact).toBe(true);
    expect(ours.sha256).not.toBe(previous.sha256);
    // Now it reopens.
    const second = await reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Again", managersMayFix: false });
    await closeMonthAgain(pool, owner, second.reopened[0]?.id ?? "");
    await drain();
  });
  // Post-#240 audit CP25 (migration 223): after five failed tries the worker stops; the page shows it, reopening says
  // so, and the owner's retry gives the same version five more tries. Reopening still waits for the frozen copy.
  it("a copy the worker gave up on is shown, can be tried again by the owner, and reopening waits for it", async () => {
    await drain();
    const open = await reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Stuck copy check", managersMayFix: false });
    await sold(owner, 444);
    await closeMonthAgain(pool, owner, open.reopened[0]?.id ?? "");
    // Five tries for each view that each fail mid-copy (claimed, then the lease runs out without a save).
    for (let i = 0; i < 30; i += 1) {
      const claimed = await withWorkerTransaction(worker, async (client) => (await client.query<{ v: unknown }>("SELECT bm.month_copy_claim() AS v")).rows[0]?.v);
      if (claimed === null) break;
      await asExecutor("UPDATE bm.month_copies SET lease_until = clock_timestamp() - interval '1 second' WHERE tenant_id = $1 AND status = 'building'", [tenant]);
    }
    expect(await drain()).toEqual([]);
    const cell = async () => (await readMonthsOverview(pool, owner)).months.find(m => m.month === month)?.cells.find(c => c.location_id === station);
    expect((await cell())?.copy_stuck).toBe(true);
    await expect(reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Again", managersMayFix: false }))
      .rejects.toMatchObject({ constraint: "month_copy_stuck" });
    // Only the owner can ask for it again.
    expect(await code(retryMonthCopy(pool, accountant, station, month))).toBe("BM403");
    const retried = await retryMonthCopy(pool, owner, station, month);
    expect(retried.retried).toBeGreaterThanOrEqual(1);
    expect((await cell())?.copy_stuck).toBe(false);
    await expect(reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Again", managersMayFix: false }))
      .rejects.toMatchObject({ constraint: "month_copy_pending" });
    expect((await drain()).every(status => status === "saved")).toBe(true);
    const kept = (await copies()).rows.filter(r => r.version === retried.version);
    expect(kept.length).toBeGreaterThanOrEqual(2);
    expect(kept.every(r => r.status === "frozen")).toBe(true);
    const again = await reopenMonth(pool, { sessionId: owner, locationId: station, month, reason: "Again", managersMayFix: false });
    await closeMonthAgain(pool, owner, again.reopened[0]?.id ?? "");
    await drain();
  });
  // Post-#240 audit CP15 (migration 226): an accountant added after the month was reopened gets version 1 too, made
  // from the owner's frozen version 1 and narrowed to that accountant's view; the version closed now is copied live,
  // and narrowing the owner's copy of it gives the same files the live read gave.
  it("a later accountant gets earlier versions from the frozen owner copy, narrowed to the view", async () => {
    await drain();
    const owners = async (v: number) => readMonthCopy(pool, owner, station, month, v);
    const kept = (await copies()).rows.filter(r => r.status === "frozen");
    const latest = Math.max(...kept.map(r => r.version));
    expect(latest).toBeGreaterThanOrEqual(2);
    const to = `copy-later-${randomUUID()}@example.test`;
    const invited = await inviteAccountant(pool, { sessionId: owner, email: to, expiresInHours: 24, idempotencyKey: randomUUID(),
      scope: { legal_entities: [llc], locations: [], areas: ["sales", "fuel", "payouts", "pay"], show_pay_rates: false, ends_on: null } });
    const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to]);
    const later = await session(user.rows[0]?.id ?? "", "email_otp", null);
    await redeemEnrollmentInvitation(pool, later, invited.secret, randomUUID());
    const statuses = await drain();
    expect(statuses).toContain("derived");
    const list = (await listMonthCopies(pool, later, station, month)).items;
    expect(list.map(i => i.version)).toEqual(Array.from({ length: latest }, (_, i) => i + 1));
    expect(list.filter(i => i.version < latest).every(i => i.provenance === "derived")).toBe(true);
    const project = async (files: unknown) => (await inspect.query<{ v: Record<string, unknown> }>(
      "SELECT bm.month_copy_project($1, $2::jsonb, ARRAY['fuel','pay','payouts','sales'], false) AS v", [tenant, JSON.stringify(files)])).rows[0]?.v;
    const first = await readMonthCopy(pool, later, station, month, 1), ownerFirst = await owners(1);
    expect(first.intact).toBe(true);
    expect(first.source_sha256).toBe(ownerFirst.sha256);
    // Values come from frozen version 1, not from today's numbers.
    expect(first.files).toEqual(await project(ownerFirst.files));
    const current = await owners(latest);
    expect((first.files.summary as { by_location: unknown }).by_location).not.toEqual((current.files.summary as { by_location: unknown }).by_location);
    // Only the view's files and blocks.
    expect(Object.keys(first.files).sort()).toEqual(["fuel", "pay", "payouts", "sales", "summary"]);
    expect(JSON.stringify((first.files.summary as { by_location: unknown }).by_location)).not.toMatch(/"cash"|"ebt"/u);
    // The live copy of the version closed now equals the owner's copy of it narrowed the same way (month status aside).
    const live = await readMonthCopy(pool, later, station, month, latest);
    expect(live.provenance).not.toBe("derived");
    const narrowed = await project(current.files) as Record<string, unknown> & { summary: Record<string, unknown> };
    const liveFiles = live.files as Record<string, unknown> & { summary: Record<string, unknown> };
    expect({ ...liveFiles, summary: { ...liveFiles.summary, month: null } }).toEqual({ ...narrowed, summary: { ...narrowed.summary, month: null } });
    // A first accountant's copies are untouched; an earlier owner-only version without a copy stays without one.
    expect((await copies()).rows.filter(r => r.status === "frozen" && kept.some(k => k.version === r.version && k.profile === r.profile))
      .map(r => r.sha256)).toEqual(kept.map(r => r.sha256));
  });
  // Post-#252 audit CP30 (migration 232): a copy made for a later accountant view from an owner copy that was captured
  // after the month closed says so, with the time it was captured; one made from a copy kept as the month closed says that.
  it("a derived copy says what its source copy was, and when it was kept", async () => {
    await drain();
    const earlier = monthOf(-4);
    const ownerEarlier = (await inspect.query<{ id: string; sha256: string; frozen_at: Date; provenance: string }>(
      "SELECT id, sha256, frozen_at, provenance FROM bm.month_copies WHERE tenant_id = $1 AND month = $2 AND version = 1 AND profile = bm.month_copy_key(ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt'], true)",
      [tenant, earlier])).rows[0];
    expect(ownerEarlier?.provenance).toBe("captured_later");
    // That month is reopened and closed again (version 2), then an accountant with another view is added.
    const opened = await reopenMonth(pool, { sessionId: owner, locationId: station, month: earlier, reason: "Baseline check", managersMayFix: false });
    await closeMonthAgain(pool, owner, opened.reopened[0]?.id ?? "");
    await drain();
    const to = `copy-source-${randomUUID()}@example.test`;
    const invited = await inviteAccountant(pool, { sessionId: owner, email: to, expiresInHours: 24, idempotencyKey: randomUUID(),
      scope: { legal_entities: [llc], locations: [], areas: ["sales", "cash"], show_pay_rates: false, ends_on: null } });
    const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to]);
    const viewer = await session(user.rows[0]?.id ?? "", "email_otp", null);
    await redeemEnrollmentInvitation(pool, viewer, invited.secret, randomUUID());
    await drain();
    const derived = await readMonthCopy(pool, viewer, station, earlier, 1);
    expect(derived).toMatchObject({ provenance: "derived", source_provenance: "captured_later", source_sha256: ownerEarlier?.sha256, intact: true });
    expect(new Date(String(derived.source_frozen_at)).getTime()).toBe(ownerEarlier?.frozen_at.getTime());
    expect((await listMonthCopies(pool, viewer, station, earlier)).items.find((i) => i.version === 1)).toMatchObject({ provenance: "derived", source_provenance: "captured_later" });
    // From a copy kept as the month closed (the other month's version 1): it says so.
    expect(await readMonthCopy(pool, viewer, station, month, 1)).toMatchObject({ provenance: "derived", source_provenance: "as_closed" });
    // Copies that are not derived have no source.
    expect(await readMonthCopy(pool, ownerOtp, station, earlier, 1)).toMatchObject({ provenance: "captured_later", source_provenance: null });
  });
});
