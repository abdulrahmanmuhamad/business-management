import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, approveQuickbooksCompany, assignLocation, beginQuickbooksSend, endQuickbooksSend, beginQuickbooksWorkerSend, createDatabasePool, createPayout, createTenantFoundation,
  finishQuickbooksConnect, inviteAccountant, noteQuickbooksExport, provisionIdentity, provisionTenantPrimaryOwner, readAccountantChangeList,
  readAccountantFuel, readAccountantPayouts, readAccountantPhoto, readAccountantSummary, readAccountantUnseen, readQuickbooksDue, readQuickbooksExport, readQuickbooksPage, readQuickbooksSource,
  redeemEnrollmentInvitation, saveQuickbooksApp, saveQuickbooksConnection, saveQuickbooksSettings, startQuickbooksConnect, type AccountantArea
} from "@bm/database";
import { buildJournal, type QbSource } from "@bm/integrations";

// Audit containment, 22 Nov 2026 (migration 173): payroll payouts stay private from an accountant without the Employee pay
// switch. Migration 176 turned sending back on with an owner-approved company; change-only files stay paused.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const workerPool = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

const tenant = randomUUID(), llc = randomUUID(), liberty = randomUUID();
const month = { from: "2026-09-01", through: "2026-09-30" };
let owner = "", ownerSession = "", payoutsOnly = "", withPay = "";
let payroll = { id: "", revision: "" }, vendor = { id: "", revision: "" };

async function session(userId: string, selected: string | null): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), selected]);
  return id;
}
async function accountant(areas: AccountantArea[]): Promise<string> {
  const email = `acct-privacy-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: ownerSession, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [llc], locations: [], areas, show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [email]);
  const id = await session(user.rows[0]?.id ?? "", null);
  await redeemEnrollmentInvitation(pool, id, invited.secret, randomUUID());
  return id;
}
/** "BM409:qb_paused" for a refused call, undefined when it went through. */
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) {
    const e = caught as { code?: string; constraint?: string };
    return e.constraint ? `${e.code}:${e.constraint}` : e.code;
  }
  return undefined;
}
const changeRow = (record: string, revision: string) => inspect.query(
  `INSERT INTO bm.closed_month_changes (tenant_id,location_id,month,business_date,area,record_type,record_id,operation,actor_id,before,after)
   VALUES ($1,$2,'2026-09-01','2026-09-12','payouts','operation_record_revisions',$3,'INSERT',$4,NULL,$5) RETURNING area`,
  [tenant, liberty, record, owner, JSON.stringify({ id: revision, operation_record_id: record, state: "active" })]);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llc, locationId: liberty, tenantName: "Synthetic payroll privacy", legalEntityName: "LLC [privacy]",
    locationName: "Liberty", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  owner = await provisionIdentity(pool, { email: `acct-privacy-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, owner);
  ownerSession = await session(owner, tenant);
  payoutsOnly = await accountant(["sales", "payouts", "receipts"]);
  withPay = await accountant(["sales", "payouts", "receipts", "pay"]);

  // Postgres 18 (CI) runs a deferred check as the role that queued it; on older servers give them that behaviour.
  if (Number((await inspect.query<{ v: string }>("SELECT current_setting('server_version_num') v")).rows[0]?.v ?? "180000") < 180000) {
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      const fns = await c.query<{ f: string }>(`SELECT DISTINCT t.tgfoid::regprocedure::text f FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tginitdeferred AND NOT p.prosecdef AND pg_get_userbyid(p.proowner) = 'bm_queue_executor'`);
      for (const row of fns.rows) await c.query(`ALTER FUNCTION ${row.f} SECURITY DEFINER`);
      await c.query("COMMIT");
    } finally { c.release(); }
  }
  // September at Liberty: one employee paid in cash, one vendor paid by check.
  const wendy = await provisionIdentity(pool, { email: `acct-privacy-wendy-${randomUUID()}@example.test`, name: "Wendy Worker", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: owner, subjectUserId: wendy, role: "employee", idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: owner, membershipId: membership, locationId: liberty, role: "employee",
    activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  // Paid for September: the membership has to be active by then.
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at = '2020-01-01T00:00:00Z' WHERE tenant_id = $1 AND id = $2", [tenant, membership]);
  await createPayout(pool, { sessionId: ownerSession, locationId: liberty, occurredAt: "2026-09-12T12:00:00Z", shiftAssignmentId: null, method: "Cash",
    purpose: "Payroll", paySubjectId: relation, amount: { currency: "USD", minorUnits: "41000" }, idempotencyKey: randomUUID() });
  await createPayout(pool, { sessionId: ownerSession, locationId: liberty, occurredAt: "2026-09-12T13:00:00Z", shiftAssignmentId: null, method: "Check", checkNumber: "77",
    purpose: "Vendor", amount: { currency: "USD", minorUnits: "9600" }, vendor: { kind: "other", otherName: "Ice Express" }, invoiceNumber: "4471", idempotencyKey: randomUUID() });
  const records = await inspect.query<{ id: string; revision: string; purpose: string }>(`SELECT h.id, h.current_revision_id revision, p.purpose FROM bm.operation_records h
    JOIN bm.payout_revisions p ON p.tenant_id = h.tenant_id AND p.operation_revision_id = h.current_revision_id WHERE h.tenant_id = $1`, [tenant]);
  payroll = records.rows.find(r => r.purpose === "Payroll") ?? payroll;
  vendor = records.rows.find(r => r.purpose === "Vendor") ?? vendor;
  // Months close from January 2026 for this business, so September is closed.
  await inspect.query("INSERT INTO bm.month_close_settings (tenant_id,starts_with) VALUES ($1,'2026-01-01')", [tenant]);
});

describe("payroll stays private without the Employee pay switch", () => {
  it("payouts page lists payroll payouts only with Employee pay", async () => {
    const hidden = await readAccountantPayouts(pool, { sessionId: payoutsOnly, place: "all", ...month });
    expect(hidden.pay_allowed).toBe(false);
    expect(hidden.items.map(i => i.purpose)).toEqual(["Vendor"]);
    expect(JSON.stringify(hidden)).not.toContain("Wendy");
    const shown = await readAccountantPayouts(pool, { sessionId: withPay, place: "all", ...month });
    expect(shown.pay_allowed).toBe(true);
    expect(shown.items.find(i => i.purpose === "Payroll")).toMatchObject({ amount_cents: 41000, paid_to: "Wendy W." });
  });

  it("summary has no Employee pay total without the switch", async () => {
    const hidden = await readAccountantSummary(pool, { sessionId: payoutsOnly, place: "all", ...month });
    expect(hidden.by_location[liberty]?.payouts).toEqual({ vendors: 9600, owner: 0, count: 1, added: [] });
    const shown = await readAccountantSummary(pool, { sessionId: withPay, place: "all", ...month });
    expect(shown.by_location[liberty]?.payouts).toEqual({ vendors: 9600, pay: 41000, owner: 0, count: 2, added: [] });
  });

  it("QuickBooks source leaves payroll out and says so; the journal notes it", async () => {
    const hidden = await readQuickbooksSource(pool, payoutsOnly, liberty, month.from, month.through) as unknown as QbSource;
    expect(hidden.payouts?.map(p => p.purpose)).toEqual(["Vendor"]);
    expect(hidden.payroll_left_out).toBe(true);
    expect(buildJournal(hidden, { entry_per: "day", accounts: {} }).notes.join(" ")).toContain("Employee pay payouts are not shown");
    const shown = await readQuickbooksSource(pool, withPay, liberty, month.from, month.through) as unknown as QbSource;
    expect(shown.payouts?.map(p => p.purpose).sort()).toEqual(["Payroll", "Vendor"]);
    expect(shown.payroll_left_out).toBe(false);
  });

  it("a closed-month change to a payroll payout is filed under Employee pay", async () => {
    expect((await changeRow(payroll.id, payroll.revision)).rows[0]?.area).toBe("pay");
    expect((await changeRow(vendor.id, vendor.revision)).rows[0]?.area).toBe("payouts");
    expect(await readAccountantUnseen(pool, payoutsOnly)).toBe(1);
    expect(await readAccountantUnseen(pool, withPay)).toBe(2);
    expect((await readAccountantChangeList(pool, payoutsOnly, false)).items.map(i => i.label)).toEqual(["Vendor payout · Ice Express"]);
  });
});

describe("QuickBooks sending (migration 176 turned the pause off)", () => {
  beforeAll(async () => {
    await saveQuickbooksApp(pool, { sessionId: ownerSession, environment: "sandbox", clientId: "ABcdef123456", secretEnc: "v1." + "s".repeat(40) });
    const state = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
    await startQuickbooksConnect(pool, withPay, liberty, state);
    await finishQuickbooksConnect(pool, withPay, state);
    await saveQuickbooksConnection(pool, { sessionId: withPay, locationId: liberty, environment: "sandbox", realmId: "9130351", company: "Liberty LLC",
      accessEnc: "v1.access", refreshEnc: "v1.refresh", accessExpires: new Date(Date.now() + 3600_000), refreshExpires: null });
    await saveQuickbooksSettings(pool, { sessionId: withPay, locationId: liberty, accounts: {}, entryPer: "day", autoSend: true });
    await inspect.query("UPDATE bm.qb_locations SET send_from = '2026-09-01' WHERE tenant_id = $1 AND location_id = $2", [tenant, liberty]);
    await inspect.query("INSERT INTO bm.month_close_settings (tenant_id, starts_with) VALUES ($1, '2026-01-01') ON CONFLICT DO NOTHING", [tenant]);
  });
  const conn = async () => (await inspect.query<{ id: string }>("SELECT id FROM bm.qb_connections WHERE tenant_id = $1 AND status = 'active'", [tenant])).rows[0]?.id ?? "";

  it("sending is on; only the change-only files stay paused", async () => {
    expect((await inspect.query("SELECT sending_paused, change_files_paused FROM bm.qb_switches")).rows).toEqual([{ sending_paused: false, change_files_paused: true }]);
    expect(await readQuickbooksPage(pool, withPay, "2026-09-01")).toMatchObject({ sending_paused: false, change_files_paused: true });
  });

  it("a company the owner has not approved gets nothing, from the page or the worker", async () => {
    expect(await refused(beginQuickbooksSend(pool, withPay, liberty, "2026-09-01", "month"))).toBe("BM409:qb_company_not_approved");
    expect((await readQuickbooksDue(workerPool)).filter(d => d.tenant_id === tenant)).toEqual([]);
    expect(await refused(beginQuickbooksWorkerSend(workerPool, tenant, await conn(), "2026-09-01"))).toBe("BM409:qb_company_not_approved");
    expect((await inspect.query("SELECT 1 FROM bm.qb_sends WHERE tenant_id = $1", [tenant])).rowCount).toBe(0);
  });

  it("only the owner approves, and only the company he was shown", async () => {
    expect(await refused(approveQuickbooksCompany(pool, withPay, liberty, "9130351"))).toBe("BM403");
    expect(await refused(approveQuickbooksCompany(pool, ownerSession, liberty, "5550001"))).toBe("BM409:qb_company_changed");
    await approveQuickbooksCompany(pool, ownerSession, liberty, "9130351");
    expect((await readQuickbooksPage(pool, withPay, "2026-09-01")).locations[0]?.approval).toMatchObject({ approved: true, approved_company: "Liberty LLC" });
  });

  it("stops a month whose Employee pay the accountant may not see, instead of leaving the books short", async () => {
    // With Employee pay the month starts; the snapshot is read in the same statement.
    const ok = await beginQuickbooksSend(pool, withPay, liberty, "2026-09-01", "month");
    expect(ok.source).toMatchObject({ payroll_left_out: false });
    await endQuickbooksSend(pool, withPay, liberty, ok.send_id, false, {}, "test");
    // Without it the snapshot refuses (checked as the database role that starts the send).
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      const begun = await c.query<{ b: { send_id: string } }>("SELECT bm.qb_send_begin($1,$2,'2026-09-01','month',NULL) b", [tenant, await conn()]);
      await expect(c.query("SELECT bm.qb_frozen_source($1, ARRAY['sales','payouts']::text[], $2, '2026-09-01', $3)", [tenant, liberty, begun.rows[0]?.b.send_id]))
        .rejects.toMatchObject({ code: "BM409", constraint: "qb_payroll_hidden" });
    } finally { await c.query("ROLLBACK"); c.release(); }
    expect((await inspect.query("SELECT 1 FROM bm.qb_sends WHERE tenant_id = $1 AND status = 'sending'", [tenant])).rowCount).toBe(0);
  });

  it("refuses change-only files and keeps full-month files", async () => {
    expect(await refused(noteQuickbooksExport(pool, withPay, liberty, "2026-09-01", "month", { "payout:x": { doc: "LIBE-P1" } }))).toBeUndefined();
    expect(await refused(readQuickbooksExport(pool, withPay, liberty, "2026-09-01"))).toBe("BM409:qb_paused");
    expect(await refused(noteQuickbooksExport(pool, withPay, liberty, "2026-09-01", "change", {}))).toBe("BM409:qb_paused");
    const kinds = await inspect.query<{ kind: string }>("SELECT kind FROM bm.qb_exports WHERE tenant_id = $1", [tenant]);
    expect(kinds.rows).toEqual([{ kind: "month" }]);
  });

  it("the switches are not writable by the web or worker roles", async () => {
    for (const p of [pool, workerPool]) {
      expect(await refused(p.query("UPDATE bm.qb_switches SET sending_paused = true"))).toBe("42501");
      expect(await refused(p.query("UPDATE bm.qb_locations SET approved_realm_id = '1'"))).toBe("42501");
    }
  });
});

// Post-#240 audit CP02 (migration 217): a photo filed on a Payroll payout stays private even when the same photo is
// also on a record the accountant may see (a Vendor payout, a fuel delivery), and a fuel photo waiting for the owner's
// review is not shown to accountants.
describe("one photo on Payroll and on another record stays private to an accountant without Employee pay", () => {
  let fuelOnly = "", shared = "", vendorOnly = "", fuelShared = "", review = "";
  async function photo(): Promise<string> {
    const id = randomUUID(), c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query("SET CONSTRAINTS ALL DEFERRED");
      await c.query(`INSERT INTO bm.evidence_objects (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
        VALUES ($1,$2,$3,'entry_attachment','manual_upload','operational','clean',1,$4)`, [tenant, id, liberty, owner]);
      await c.query(`INSERT INTO bm.evidence_object_versions (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
        VALUES ($1,$2,1,'slip.jpg','image/jpeg',32,$3,'local_private',$4,$5)`, [tenant, id, "c".repeat(64), `tenants/${tenant}/evidence/${id}/versions/1/original`, owner]);
      await c.query("COMMIT");
    } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
    return id;
  }
  const link = (revision: string, evidence: string) => inspect.query(`INSERT INTO bm.operation_revision_evidence (tenant_id,location_id,operation_revision_id,evidence_id,evidence_object_version)
    VALUES ($1,$2,$3,$4,1)`, [tenant, liberty, revision, evidence]);
  const delivery = (evidence: string, needsReview = false) => inspect.query(`INSERT INTO bm.fuel_ledger_delivery_photos (tenant_id,location_id,record_id,evidence_id,added_by,kind,needs_review)
    VALUES ($1,$2,$3,$4,$5,'delivery',$6)`, [tenant, liberty, randomUUID(), evidence, owner, needsReview]);
  beforeAll(async () => {
    fuelOnly = await accountant(["fuel", "payouts", "receipts"]);
    shared = await photo(); vendorOnly = await photo(); fuelShared = await photo(); review = await photo();
    await link(vendor.revision, shared); await link(payroll.revision, shared);
    await link(vendor.revision, vendorOnly);
    await delivery(fuelShared); await link(payroll.revision, fuelShared);
    await delivery(review, true);
  });
  it("refuses the shared photo through the Vendor payout without Employee pay, and gives it with Employee pay", async () => {
    expect(await readAccountantPhoto(pool, payoutsOnly, shared)).toBeNull();
    expect(await readAccountantPhoto(pool, withPay, shared)).toMatchObject({ id: shared });
    expect(await readAccountantPhoto(pool, payoutsOnly, vendorOnly)).toMatchObject({ id: vendorOnly });
  });
  it("leaves the shared photo out of the Vendor payout's photo list (and so out of the package) without Employee pay", async () => {
    const photosOf = async (session: string) => (await readAccountantPayouts(pool, { sessionId: session, place: "all", from: month.from, through: month.through }))
      .items.find(i => i.purpose === "Vendor")?.photos;
    expect((await photosOf(payoutsOnly))?.sort()).toEqual([vendorOnly]);
    expect((await photosOf(withPay))?.sort()).toEqual([shared, vendorOnly].sort());
  });
  it("refuses a fuel delivery photo that is also on a Payroll payout, and a fuel photo waiting for review", async () => {
    expect(await readAccountantPhoto(pool, fuelOnly, fuelShared)).toBeNull();
    expect(await readAccountantPhoto(pool, fuelOnly, review)).toBeNull();
    const fuel = await readAccountantFuel(pool, { sessionId: fuelOnly, place: "all", from: month.from, through: month.through });
    expect(JSON.stringify(fuel)).not.toContain(fuelShared);
    expect(JSON.stringify(fuel)).not.toContain(review);
  });
});
