import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, claimAccountantMail, closeMonthAgain, recheckAccountantMail, finalAccountantMail, createDatabasePool, createTenantFoundation, databaseErrorConstraint,
  inviteAccountant, provisionIdentity, provisionTenantPrimaryOwner, readAccountantChanges, readFuelLedger, readMonthChanges, readMonthsOverview,
  redeemEnrollmentInvitation, reopenMonth as reopenMonthNow, saveFuelLedgerDay, saveFuelLedgerSettings, setFuelLedgerStart, settleAccountantMail, startMonthClosing
} from "@bm/database";
import { keepClosedMonthCopies } from "./month-copy-worker";
// Migration 209: the closed version is kept before a reopening; run the month-copy worker first, as the app does.
const reopenMonth = async (...args: Parameters<typeof reopenMonthNow>) => { await keepClosedMonthCopies(worker); return reopenMonthNow(...args); };

// Owner, 19 Nov 2026: a month closes 36 h after its last day; only the owner reopens it (migration 166).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) throw new Error("Tests require isolated test database URLs.");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (workerUrl === undefined) throw new Error("Tests require the isolated worker database URL.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), worker = createDatabasePool(workerUrl);
const tenant = randomUUID(), llc = randomUUID(), station = randomUUID();
let ownerUser = "", ownerPasskey = "", ownerOtp = "", managerSession = "", accountantSession = "";
let closedDay = "", closedMonth = "", today = "";
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });

async function session(userId: string, method: "passkey" | "email_otp", selected: string | null = tenant): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours',$4,statement_timestamp(),$5)`, [id, userId, randomUUID().replaceAll("-", ""), method, selected]);
  return id;
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return databaseErrorConstraint(caught) ?? (caught as { code?: string }).code; }
  return undefined;
}
const sold = (sessionId: string, value: number) => saveFuelLedgerDay(pool, { sessionId, locationId: station, businessDate: closedDay, entries: [{ product: "regular", field: "sold", value }] });
const monthOf = (offset: number) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: station, tenantName: "Synthetic month close", legalEntityName: "LLC [month]",
    locationName: "Liberty [month]", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `month-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  ownerPasskey = await session(ownerUser, "passkey");
  ownerOtp = await session(ownerUser, "email_otp");
  const managerUser = await provisionIdentity(pool, { email: `month-manager-${randomUUID()}@example.test`, name: "Mohamed", emailVerified: true });
  const manager = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: managerUser, role: "manager", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: manager, locationId: station, role: "manager", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  managerSession = await session(managerUser, "passkey");
  today = (await readFuelLedger(pool, { sessionId: ownerPasskey, locationId: station, throughDate: "2026-01-01" })).today;
  closedMonth = monthOf(-2); closedDay = closedMonth;
  await saveFuelLedgerSettings(pool, { sessionId: ownerPasskey, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: "split", capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId: ownerPasskey, locationId: station, starts: (["regular", "premium"] as const).map(product => ({ product, start_date: monthOf(-3), opening: 5000 })) });
  // The accountant for this station.
  const to = `month-acct-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: ownerPasskey, email: to, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [llc], locations: [], areas: ["fuel", "sales"], show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [to]);
  accountantSession = await session(user.rows[0]?.id ?? "", "email_otp", null);
  await redeemEnrollmentInvitation(pool, accountantSession, invited.secret, randomUUID());
});

describe("closing months", () => {
  it("a business without a closing start is never closed; starting closes from this month on", async () => {
    await sold(ownerPasskey, 100);
    expect((await readMonthsOverview(pool, ownerPasskey)).starts_with).toBeNull();
    expect((await startMonthClosing(pool, ownerPasskey)).starts_with).toBe(monthOf(0));
    await sold(ownerPasskey, 101);
    // Move the start back (as the migration did for existing businesses) so older months close.
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      await c.query("UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2", [monthOf(-3), tenant]);
      await c.query("COMMIT");
    } finally { c.release(); }
  });

  it("closes 36 hours after the last day ends, in the station's time zone", async () => {
    const value = await inspect.query<{ at: Date }>("SELECT bm.month_closes_at($1, $2, DATE '2026-10-01') AS at", [tenant, station]);
    expect(value.rows[0]?.at.toISOString()).toBe("2026-11-02T17:00:00.000Z");
  });

  it("nobody can change a closed month, the owner included", async () => {
    expect(await refused(sold(ownerPasskey, 102))).toBe("month_closed");
    const overview = await readMonthsOverview(pool, ownerPasskey);
    const cell = overview.months.find(month => month.month === closedMonth)?.cells[0];
    expect(cell).toMatchObject({ location_id: station, closed: true, reopening: null });
    expect(overview.months.find(month => month.month === monthOf(0))?.cells[0]?.closed).toBe(false);
  });

  it("only the owner reopens, with a fresh passkey sign-in and a reason", async () => {
    expect(await refused(reopenMonth(pool, { sessionId: managerSession, locationId: station, month: closedMonth, reason: "Fix", managersMayFix: false }))).toBe("BM403");
    expect(await refused(reopenMonth(pool, { sessionId: ownerOtp, locationId: station, month: closedMonth, reason: "Invoice typed wrong", managersMayFix: false }))).toBe("month_reopen_passkey");
    expect(await refused(reopenMonth(pool, { sessionId: ownerPasskey, locationId: station, month: closedMonth, reason: " ", managersMayFix: false }))).toBe("BM422");
    expect(await refused(reopenMonth(pool, { sessionId: ownerPasskey, locationId: station, month: monthOf(0), reason: "Not closed yet", managersMayFix: false }))).toBe("month_not_closed");
    const opened = await reopenMonth(pool, { sessionId: ownerPasskey, locationId: station, month: closedMonth, reason: "Invoice typed wrong", managersMayFix: false });
    expect(opened.reopened).toHaveLength(1);
    await sold(ownerPasskey, 104);
    await sold(ownerPasskey, 105);
    const cell = (await readMonthsOverview(pool, ownerPasskey)).months.find(month => month.month === closedMonth)?.cells[0];
    expect(cell?.reopening).toMatchObject({ reason: "Invoice typed wrong", managers_may_fix: false });
    expect(cell?.reopening?.changes).toBeGreaterThanOrEqual(2);
    // A save that updates an existing day is logged once, as a change (not also as "added").
    const logged = await inspect.query<{ operation: string }>(
      "SELECT operation FROM bm.closed_month_changes WHERE tenant_id = $1 AND record_type = 'fuel_ledger_days' ORDER BY changed_at", [tenant]);
    expect(logged.rows.map(row => row.operation)).toEqual(["UPDATE", "UPDATE"]);
    const changes = await readMonthChanges(pool, ownerPasskey, station, closedMonth);
    expect(changes.items[0]).toMatchObject({ who: "Olivia Owner", why: "Invoice typed wrong", business_date: closedDay });

    // The accountant sees the change and gets one email for the reopening.
    const seen = await readAccountantChanges(pool, accountantSession);
    expect(seen.items[0]).toMatchObject({ location: "Liberty [month]", month: closedMonth, why: "Invoice typed wrong" });
    // Changes made close together wait 5 minutes and share one email, which lists them (migration 167).
    const drain = async () => {
      await inspect.query("UPDATE bm.accountant_mail_queue SET available_at = clock_timestamp() WHERE tenant_id = $1 AND settled_at IS NULL", [tenant]);
      // Other test businesses may have emails waiting too: drain the queue and keep this business's.
      const mails: NonNullable<Awaited<ReturnType<typeof claimAccountantMail>>>[] = [];
      for (let mail = await claimAccountantMail(worker); mail !== null; mail = await claimAccountantMail(worker)) {
        if (mail.tenant_id === tenant) mails.push(mail);
        expect(await settleAccountantMail(worker, { id: mail.id, token: mail.token, outcome: "accepted" })).toBe(true);
      }
      return mails;
    };
    const queued = await inspect.query<{ waits: boolean }>(
      "SELECT available_at > clock_timestamp() + interval '4 minutes' AS waits FROM bm.accountant_mail_queue WHERE tenant_id = $1 AND settled_at IS NULL", [tenant]);
    expect(queued.rows).toEqual([{ waits: true }]);
    const ours = await drain();
    expect(ours).toHaveLength(1);
    expect(ours[0]?.email).toMatch(/^month-acct-/u);
    expect(ours[0]?.content).toMatchObject({ location: "Liberty [month]", reason: "Invoice typed wrong" });
    expect(ours[0]?.content.month).toMatch(/^[A-Z][a-z]+ \d{4}$/u);
    expect(ours[0]?.content.total).toBeGreaterThanOrEqual(2);
    expect(ours[0]?.content.items.at(-1)).toMatchObject({ label: "Fuel · Regular (87)", after: "Sold 105 gal", who: "Owner" });
    expect(ours[0]?.content.items.at(-1)?.before).toMatch(/^(Sold 104 gal|New record)$/u);

    // A later change in the same reopening gets its own email with only what is new.
    await sold(ownerPasskey, 107);
    const later = await drain();
    expect(later).toHaveLength(1);
    expect(later[0]?.content.items.every(item => item.after !== "Sold 105 gal")).toBe(true);
    expect(later[0]?.content.items.some(item => item.after === "Sold 107 gal")).toBe(true);

    // Closing again locks it at once.
    expect(await closeMonthAgain(pool, ownerPasskey, opened.reopened[0]?.id ?? "")).toEqual({ state: "closed" });
    expect(await refused(sold(ownerPasskey, 106))).toBe("month_closed");

    // A second reopening (all stations) records whether managers may fix too.
    await reopenMonth(pool, { sessionId: ownerPasskey, locationId: null, month: closedMonth, reason: "Late delivery", managersMayFix: true });
    expect((await readMonthsOverview(pool, ownerPasskey)).months.find(month => month.month === closedMonth)?.cells[0]?.reopening)
      .toMatchObject({ reason: "Late delivery", managers_may_fix: true, changes: 0 });

    // FIN-07 (migration 189): numbered versions, and what each change changed (before and after).
    await sold(ownerPasskey, 150);
    const versions = await readMonthChanges(pool, ownerPasskey, station, closedMonth);
    expect(versions.versions).toEqual([
      expect.objectContaining({ version: 1, open: false, reason: null }),
      expect.objectContaining({ version: 2, open: false, reason: "Invoice typed wrong", opened_by: "Olivia Owner", changes: expect.any(Number) }),
      expect.objectContaining({ version: 3, open: true, reason: "Late delivery", closed_at: null })]);
    expect(versions.versions?.[2]?.changes).toBeGreaterThan(0);
    expect(versions.items.filter(item => item.record_type === "fuel_ledger_days" && item.version === 3).flatMap(item => item.fields ?? []))
      .toContainEqual({ field: "sold", before: 107, after: 150 });
    expect(versions.items.filter(item => item.version === 2).length).toBeGreaterThanOrEqual(2);
    for (const item of versions.items) for (const f of item.fields ?? []) expect(f.field).not.toMatch(/(_id|_by|^version|^updated_at|^created_at)$/u);
  });
});

// Hardening before the first close (22 Nov 2026, migration 174): SEC-09 and FIN-07.
describe("accountant emails are authorized when claimed and again before they are sent", () => {
  const setAccess = (status: "active" | "lapsed") => inspect.query("UPDATE bm.accountant_access SET status = $2 WHERE tenant_id = $1", [tenant, status]);
  const outcomes = async () => (await inspect.query<{ outcome: string | null }>(
    "SELECT outcome FROM bm.accountant_mail_queue WHERE tenant_id = $1 ORDER BY created_at DESC, id", [tenant])).rows.map(row => row.outcome);
  const claimOurs = async () => {
    await inspect.query("UPDATE bm.accountant_mail_queue SET available_at = clock_timestamp() WHERE tenant_id = $1 AND settled_at IS NULL", [tenant]);
    const mine: NonNullable<Awaited<ReturnType<typeof claimAccountantMail>>>[] = [];
    for (let mail = await claimAccountantMail(worker); mail !== null; mail = await claimAccountantMail(worker)) {
      if (mail.tenant_id === tenant) mine.push(mail);
      else await settleAccountantMail(worker, { id: mail.id, token: mail.token, outcome: "accepted" });
    }
    return mine;
  };

  it("an accountant whose access has ended is not emailed at claim time", async () => {
    await sold(ownerPasskey, 108);
    await setAccess("lapsed");
    try {
      expect(await claimOurs()).toEqual([]);
      expect((await outcomes())[0]).toBe("not_authorized");
    } finally { await setAccess("active"); }
  });

  it("an accountant who loses access after the claim is not emailed: the recheck settles it unsent", async () => {
    await sold(ownerPasskey, 109);
    const [mail, ...rest] = await claimOurs();
    expect(rest).toEqual([]);
    expect(mail?.email).toMatch(/^month-acct-/u);
    expect(await recheckAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "" })).toBe(true);
    await setAccess("lapsed");
    try {
      expect(await recheckAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "" })).toBe(false);
      expect((await outcomes())[0]).toBe("not_authorized");
      // The claim is gone: settling afterwards changes nothing.
      expect(await settleAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "", outcome: "accepted" })).toBe(false);
    } finally { await setAccess("active"); }
  });

  it("a person who has since become a member of the business is not emailed as an accountant", async () => {
    await sold(ownerPasskey, 110);
    const user = (await inspect.query<{ user_id: string }>("SELECT user_id FROM bm.accountant_access WHERE tenant_id = $1", [tenant])).rows[0]?.user_id ?? "";
    const member = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
    try {
      expect(await claimOurs()).toEqual([]);
      expect((await outcomes())[0]).toBe("not_authorized");
    } finally { await inspect.query("UPDATE bm.tenant_memberships SET status = 'suspended' WHERE id = $1", [member]); }
  });

  // Station fixes batch 1 (22 Nov 2026, migration 177): the email carries no details and is decided right before the send.
  const areasNow = async () => (await inspect.query<{ areas: string[] }>("SELECT areas FROM bm.accountant_access WHERE tenant_id = $1", [tenant])).rows[0]?.areas ?? [];
  const setAreas = (areas: readonly string[]) => inspect.query("UPDATE bm.accountant_access SET areas = $2 WHERE tenant_id = $1", [tenant, areas]);

  it("right before the send: current address, the station, the month and how many changes he may still see", async () => {
    await sold(ownerPasskey, 111);
    const [mail] = await claimOurs();
    const user = (await inspect.query<{ user_id: string; email: string }>(
      "SELECT a.user_id, u.email FROM bm.accountant_access a JOIN bm_auth.users u ON u.id = a.user_id WHERE a.tenant_id = $1", [tenant])).rows[0];
    const moved = `moved-${randomUUID()}@example.invalid`;
    await inspect.query("UPDATE bm_auth.users SET email = $2 WHERE id = $1", [user?.user_id, moved]);
    try {
      const final = await finalAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "" });
      expect(final).toMatchObject({ email: moved, location: "Liberty [month]" });
      expect(final?.month).toMatch(/^[A-Z][a-z]+ \d{4}$/u);
      expect(final?.total).toBeGreaterThanOrEqual(1);
      expect(Object.keys(final ?? {}).sort()).toEqual(["email", "location", "month", "total"]);
      expect(await settleAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "", outcome: "accepted" })).toBe(true);
    } finally { await inspect.query("UPDATE bm_auth.users SET email = $2 WHERE id = $1", [user?.user_id, user?.email]); }
  });

  it("an area taken away after the claim leaves nothing to send", async () => {
    await sold(ownerPasskey, 112);
    const [mail] = await claimOurs();
    const before = await areasNow();
    await setAreas(before.filter(area => area !== "fuel"));
    try {
      expect(await finalAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "" })).toBeNull();
      expect((await outcomes())[0]).toBe("nothing_to_send");
      expect(await settleAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "", outcome: "accepted" })).toBe(false);
    } finally { await setAreas(before); }
  });

  it("access ended after the claim: not sent", async () => {
    await sold(ownerPasskey, 113);
    const [mail] = await claimOurs();
    await setAccess("lapsed");
    try {
      expect(await finalAccountantMail(worker, { id: mail?.id ?? "", token: mail?.token ?? "" })).toBeNull();
      expect((await outcomes())[0]).toBe("not_authorized");
    } finally { await setAccess("active"); }
  });
});

describe("one active reopening per station and month", () => {
  const active = async () => Number((await inspect.query<{ n: string }>(
    "SELECT count(*) AS n FROM bm.month_reopenings WHERE tenant_id = $1 AND location_id = $2 AND month = $3 AND closed_at IS NULL", [tenant, station, closedMonth])).rows[0]?.n);

  it("refuses a second reopening while one is running, and the database refuses a second active row", async () => {
    expect(await active()).toBe(1);
    expect(await refused(reopenMonth(pool, { sessionId: ownerPasskey, locationId: station, month: closedMonth, reason: "Again", managersMayFix: false }))).toBe("month_not_closed");
    const insert = inspect.query(
      "INSERT INTO bm.month_reopenings (tenant_id, location_id, month, reason, opened_by, ends_at) VALUES ($1,$2,$3,'Duplicate',$4,transaction_timestamp() + interval '24 hours')",
      [tenant, station, closedMonth, ownerUser]);
    await expect(insert).rejects.toMatchObject({ code: "23505" });
    expect(await active()).toBe(1);
  });

  it("a reopening that ran its 24 hours is recorded as ended, and the month can be reopened again", async () => {
    await inspect.query("UPDATE bm.month_reopenings x SET opened_at = z.t, ends_at = z.t + interval '24 hours' FROM (SELECT clock_timestamp() - interval '25 hours' AS t) z WHERE x.tenant_id = $1 AND x.location_id = $2 AND x.month = $3 AND x.closed_at IS NULL", [tenant, station, closedMonth]);
    expect(await refused(sold(ownerPasskey, 120))).toBe("month_closed");
    const again = await reopenMonth(pool, { sessionId: ownerPasskey, locationId: station, month: closedMonth, reason: "After the first ran out", managersMayFix: false });
    expect(again.reopened).toHaveLength(1);
    expect(await active()).toBe(1);
    const ended = await inspect.query<{ closed_by: string | null; same: boolean }>(
      "SELECT closed_by, closed_at = ends_at AS same FROM bm.month_reopenings WHERE tenant_id = $1 AND location_id = $2 AND month = $3 AND closed_at IS NOT NULL AND reason = 'Late delivery'", [tenant, station, closedMonth]);
    expect(ended.rows).toEqual([{ closed_by: null, same: true }]);
  });

  it("two owners reopening at the same moment open it once", async () => {
    expect(await closeMonthAgain(pool, ownerPasskey, (await inspect.query<{ id: string }>(
      "SELECT id FROM bm.month_reopenings WHERE tenant_id = $1 AND location_id = $2 AND month = $3 AND closed_at IS NULL", [tenant, station, closedMonth])).rows[0]?.id ?? "")).toEqual({ state: "closed" });
    const results = await Promise.allSettled([1, 2, 3].map(n => reopenMonth(pool, { sessionId: ownerPasskey, locationId: station, month: closedMonth, reason: `Race ${n}`, managersMayFix: false })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await active()).toBe(1);
  });
});
