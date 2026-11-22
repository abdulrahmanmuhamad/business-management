import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approveQuickbooksCompany, beginQuickbooksSend, beginQuickbooksWorkerSend, endQuickbooksWorkerSend, noteQuickbooksPlan, noteQuickbooksWorkerPlan, quickbooksPlanShown,
  withdrawQuickbooksApproval, createDatabasePool, createPayout, createTenantFoundation, disconnectQuickbooks, endQuickbooksSend,
  finishQuickbooksConnect, inviteAccountant, noteQuickbooksExport, ownerDisconnectQuickbooks, provisionIdentity, provisionTenantPrimaryOwner,
  readQuickbooksApp, readQuickbooksDue, readQuickbooksExport, readQuickbooksKeys, readQuickbooksOwner, readQuickbooksPage, readQuickbooksSource,
  redeemEnrollmentInvitation, saveQuickbooksApp, saveQuickbooksConnection, saveQuickbooksEntry, saveQuickbooksSettings, saveVendor,
  startQuickbooksConnect, type AccountantArea
} from "@bm/database";
import { buildJournal, type QbSource } from "@bm/integrations";

// Owner, 21 Nov 2026: QuickBooks Online, one company per location (migration 172).
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const workerPool = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

const tenant = randomUUID(), llcA = randomUUID(), llcB = randomUUID(), liberty = randomUUID(), dolfield = randomUUID();
const hex = () => randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
let owner = "", ownerMembership = "", ownerSession = "", acct = "", salesOnly = "", maintenance = "";

async function session(userId: string, selected: string | null): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), selected]);
  return id;
}
async function accountant(areas: AccountantArea[], entities: string[]): Promise<string> {
  const email = `acct-qb-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: ownerSession, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: entities, locations: [], areas, show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [email]);
  const id = await session(user.rows[0]?.id ?? "", null);
  await redeemEnrollmentInvitation(pool, id, invited.secret, randomUUID());
  return id;
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return (caught as { code?: string }).code; }
  return undefined;
}
/** "BM409:qb_busy" style: the code and the rule that refused it. */
async function refusedBy(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { const e = caught as { code?: string; constraint?: string }; return e.constraint ? `${e.code}:${e.constraint}` : e.code; }
  return undefined;
}
const sept = (n: number) => `2026-09-${String(n).padStart(2, "0")}`;

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llcA, locationId: liberty, tenantName: "Synthetic QuickBooks", legalEntityName: "LLC A [qb]",
    locationName: "Liberty", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  await inspect.query("INSERT INTO bm.legal_entities (tenant_id,id,name) VALUES ($1,$2,'LLC B [qb]')", [tenant, llcB]);
  await inspect.query(`INSERT INTO bm.locations (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
    VALUES ($1,$2,$3,'Dolfield','gas_station','UTC','USD',2,'22:00','00:00')`, [tenant, dolfield, llcB]);
  owner = await provisionIdentity(pool, { email: `acct-qb-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  ownerMembership = await provisionTenantPrimaryOwner(pool, tenant, owner);
  ownerSession = await session(owner, tenant);
  acct = await accountant(["sales", "fuel", "payouts", "receipts"], [llcA]);
  salesOnly = await accountant(["pay"], [llcA]);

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
  // September at Liberty: two checked POS days, a vendor payout by check, and a fuel delivery invoice.
  for (const [n, merch, fuel, taxes] of [[5, 180000, 420000, 10800], [6, 150000, 400000, 9000]] as const) {
    await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
      VALUES ($1,$2,'day',$3,$4,$6,'read',$5,'saved')`, [tenant, liberty, sept(n), owner, JSON.stringify({ merch_sales: merch, fuel_sales: fuel, taxes, total_sales: merch + fuel + taxes }), ownerMembership]);
  }
  maintenance = (await saveVendor(pool, { sessionId: ownerSession, vendorId: null, name: "Maintenance", locationIds: [liberty], joinExisting: false, key: randomUUID() })).vendor.id;
  await createPayout(pool, { sessionId: ownerSession, locationId: liberty, occurredAt: `${sept(10)}T12:00:00Z`, shiftAssignmentId: null, method: "Check", checkNumber: "1184",
    purpose: "Vendor", amount: { currency: "USD", minorUnits: "142000" }, vendor: { kind: "permanent", vendorId: maintenance }, invoiceNumber: "INV-20817", idempotencyKey: randomUUID() });
  const record = randomUUID();
  await inspect.query(`INSERT INTO bm.fuel_ledger_deliveries (tenant_id,id,location_id,business_date,product,gross,net,created_by,updated_by,record_id)
    VALUES ($1,$2,$3,$4,'regular',6010,6000,$5,$5,$6)`, [tenant, randomUUID(), liberty, sept(9), owner, record]);
  await inspect.query(`UPDATE bm.fuel_delivery_invoices SET cost_state='saved', supplier='Howard Energy', invoice_number='271309', total_cents=1792620, lines=$3::jsonb
    WHERE tenant_id=$1 AND record_id=$2`, [tenant, record, JSON.stringify([{ kind: "fuel", product: "regular", gallons_e3: 6_000_000, price_e6: 2_420_500, amount_cents: 1_452_300 },
      { kind: "tax", label: "MD motor fuel tax", gallons_e3: 6_000_000, price_e6: 567_200, amount_cents: 340_320 }])]);
  // Months close from January 2026 for this business, so September is closed.
  await inspect.query("INSERT INTO bm.month_close_settings (tenant_id,starts_with) VALUES ($1,'2026-01-01')", [tenant]);
});

describe("QuickBooks", () => {
  it("lets only the owner save the Intuit keys; the secret never comes back", async () => {
    expect(await refused(saveQuickbooksApp(pool, { sessionId: acct, environment: "sandbox", clientId: "ABcdef123456", secretEnc: "v1." + "x".repeat(40) }))).toBe("BM403");
    expect(await refused(saveQuickbooksApp(pool, { sessionId: ownerSession, environment: "sandbox", clientId: "ABcdef123456", secretEnc: null }))).toBe("BM422");
    const saved = await saveQuickbooksApp(pool, { sessionId: ownerSession, environment: "sandbox", clientId: "ABcdef123456", secretEnc: "v1." + "s".repeat(40) });
    expect(saved.page.app).toMatchObject({ environment: "sandbox", client_id_hint: "ABcd…456", updated_by: "Owner" });
    expect(JSON.stringify(saved.page)).not.toContain("sss");
    expect(saved.page.locations.map(l => l.name)).toEqual(["Dolfield", "Liberty"]);
    // The same Client ID needs no new secret.
    await saveQuickbooksApp(pool, { sessionId: ownerSession, environment: "sandbox", clientId: "ABcdef123456", secretEnc: null });
    expect(await readQuickbooksApp(pool, acct)).toMatchObject({ environment: "sandbox", client_id: "ABcdef123456", client_secret_enc: "v1." + "s".repeat(40) });
  });

  it("shows him only his locations and needs sales, fuel or payouts", async () => {
    expect(await refused(readQuickbooksPage(pool, salesOnly, "2026-09-01"))).toBe("BM403");
    const page = await readQuickbooksPage(pool, acct, "2026-09-01");
    expect(page.app).toEqual({ environment: "sandbox" });
    expect(page.locations.map(l => l.name)).toEqual(["Liberty"]);
    expect(page.locations[0]?.month).toMatchObject({ over: true, closed: true });
    expect(await refused(readQuickbooksSource(pool, acct, dolfield, sept(1), sept(30)))).toBe("BM404");
  });

  it("keeps his account names and builds balanced entries from the month", async () => {
    expect(await refused(saveQuickbooksSettings(pool, { sessionId: acct, locationId: liberty, accounts: { "bad key!": { name: "x" } }, entryPer: "day", autoSend: true }))).toBe("BM422");
    const accounts = { undeposited: { name: "Undeposited Funds", id: "4" }, inside_sales: { name: "Sales:Merchandise" }, gas_sales: { name: "Sales:Fuel" },
      sales_tax: { name: "Sales tax payable" }, fuel_cost: { name: "Cost of goods sold:Fuel" }, fuel_taxes: { name: "Cost of goods sold:Fuel taxes" },
      fuel_paid_from: { name: "Checking" }, vendor_payouts: { name: "Repairs" }, paid_check: { name: "Checking" }, [`vendor:${maintenance}`]: { name: "Repairs and maintenance" },
      payroll: { name: "  " } };
    const saved = await saveQuickbooksSettings(pool, { sessionId: acct, locationId: liberty, accounts, entryPer: "day", autoSend: true });
    expect(saved.settings).toMatchObject({ entry_per: "day", auto_send: true, accounts: { undeposited: { name: "Undeposited Funds", id: "4" } } });
    expect(saved.settings?.accounts).not.toHaveProperty("payroll");
    const source = await readQuickbooksSource(pool, acct, liberty, sept(1), sept(30)) as unknown as QbSource & { settings: { entry_per: "day"; accounts: Record<string, { name: string }> } };
    expect(source.days?.filter(d => d.status === "counted").map(d => d.date)).toEqual([sept(5), sept(6)]);
    expect(source.payouts).toEqual([expect.objectContaining({ purpose: "Vendor", method: "Check", cents: 142000, vendor_id: maintenance, check_number: "1184" })]);
    expect(source.deliveries).toEqual([expect.objectContaining({ cost: "saved", fuel_cents: 1452300, tax_cents: 340320 })]);
    expect(source).not.toHaveProperty("lottery");
    const journal = buildJournal(source, source.settings);
    expect(journal.needed).toEqual([]);
    expect(journal.entries.map(e => e.doc)).toEqual(["LIBE-S20260905", "LIBE-S20260906", expect.stringMatching(/^LIBE-F[0-9a-f]{8}$/u), expect.stringMatching(/^LIBE-P[0-9a-f]{8}$/u)]);
    expect(journal.entries[3]?.lines).toEqual([expect.objectContaining({ key: `vendor:${maintenance}`, posting: "Debit", cents: 142000 }),
      expect.objectContaining({ key: "paid_check", posting: "Credit", cents: 142000 })]);
  });

  it("connects a company through a sign-in request that is his, fresh and used once", async () => {
    const state = hex();
    expect(await startQuickbooksConnect(pool, acct, liberty, state)).toEqual({ environment: "sandbox", client_id: "ABcdef123456" });
    expect(await refused(finishQuickbooksConnect(pool, salesOnly, state))).toBe("BM403");
    expect(await finishQuickbooksConnect(pool, acct, state)).toMatchObject({ location_id: liberty, environment: "sandbox" });
    expect(await refused(finishQuickbooksConnect(pool, acct, state))).toBe("BM409");
    const view = await saveQuickbooksConnection(pool, { sessionId: acct, locationId: liberty, environment: "sandbox", realmId: "9130350", company: "Liberty Fuel LLC",
      accessEnc: "v1.access-one", refreshEnc: "v1.refresh-one", accessExpires: new Date(Date.now() + 3600_000), refreshExpires: null });
    expect(view.connection).toMatchObject({ status: "active", company_name: "Liberty Fuel LLC", environment: "sandbox" });
    expect(view.settings?.send_from).toMatch(/^\d{4}-\d{2}-01$/u);
    expect(await readQuickbooksKeys(pool, acct, liberty)).toMatchObject({ realm_id: "9130350", access_enc: "v1.access-one", client_secret_enc: "v1." + "s".repeat(40) });
  });

  it("sends a month once it is over, remembers each entry, and shows changes after sending", async () => {
    const thisMonth = new Date().toISOString().slice(0, 7) + "-01";
    expect(await refusedBy(beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "month"))).toBe("BM409:qb_company_not_approved");
    expect(await refused(approveQuickbooksCompany(pool, acct, liberty, "9130350"))).toBe("BM403");
    expect(await refusedBy(approveQuickbooksCompany(pool, ownerSession, liberty, "1111"))).toBe("BM409:qb_company_changed");
    expect((await approveQuickbooksCompany(pool, ownerSession, liberty, "9130350")).locations.find(l => l.id === liberty)?.approval).toMatchObject({ approved: true, approved_realm: "9130350", approved_company: "Liberty Fuel LLC" });
    expect(await refused(beginQuickbooksSend(pool, acct, liberty, thisMonth, "month"))).toBe("BM409");
    const begun = await beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "month");
    expect(begun.entries).toEqual({});
    // The month is read in the same statement that starts the send, and its fingerprint is kept.
    expect(begun.source).toMatchObject({ location: "Liberty", from: "2026-09-01", through: "2026-09-30", settings: { entry_per: "day" }, month: { closed: true } });
    expect((await inspect.query<{ source_hash: string }>("SELECT source_hash FROM bm.qb_sends WHERE tenant_id = $1 AND id = $2", [tenant, begun.send_id])).rows[0]?.source_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(await refused(beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "month"))).toBe("BM409");
    await saveQuickbooksEntry(pool, { sessionId: acct, locationId: liberty, connectionId: begun.connection_id, month: "2026-09-01", key: "sales:2026-09-05", qbId: "101", sync: "0", hash: "a".repeat(64), doc: "LIBE-S20260905" });
    await endQuickbooksSend(pool, acct, liberty, begun.send_id, true, { created: 1 }, null);
    const again = await beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "change");
    expect(again.entries).toEqual({ "sales:2026-09-05": { qb_id: "101", sync_token: "0", hash: "a".repeat(64), doc: "LIBE-S20260905" } });
    await endQuickbooksSend(pool, acct, liberty, again.send_id, false, {}, "QuickBooks did not answer.");
    const page = await readQuickbooksPage(pool, acct, "2026-09-01");
    expect(page.locations[0]?.sends[0]).toMatchObject({ month: "2026-09-01", status: "failed", kind: "change", error: "QuickBooks did not answer." });
    const activity = await inspect.query<{ action: string; subject: string }>("SELECT action, subject FROM bm.accountant_activity WHERE tenant_id = $1 ORDER BY recorded_at", [tenant]);
    expect(activity.rows.map(r => `${r.action}: ${r.subject}`)).toEqual(["send: Connected QuickBooks · Liberty · Liberty Fuel LLC",
      "send: Owner approved QuickBooks company · Liberty · Liberty Fuel LLC", "send: Sent to QuickBooks · September 2026 · Liberty", "send: QuickBooks send failed · September 2026 · Liberty · the change"]);
  });

  it("lets the worker send closed months by themselves, from the first month he chose", async () => {
    expect((await readQuickbooksDue(workerPool)).filter(d => d.connection_id !== undefined && d.location_id === liberty)).toEqual([]);
    await inspect.query("UPDATE bm.qb_locations SET send_from = '2026-08-01' WHERE tenant_id = $1 AND location_id = $2", [tenant, liberty]);
    const due = (await readQuickbooksDue(workerPool)).filter(d => d.location_id === liberty);
    expect(due).toEqual([expect.objectContaining({ tenant_id: tenant, month: "2026-08-01" })]);
    const begun = await beginQuickbooksWorkerSend(workerPool, tenant, due[0]?.connection_id ?? "", "2026-08-01");
    expect(begun?.keys).toMatchObject({ realm_id: "9130350" });
    expect(begun?.source).toMatchObject({ location: "Liberty", from: "2026-08-01", through: "2026-08-31", settings: { entry_per: "day" } });
  });

  it("keeps what a file held so the change can be made", async () => {
    // Full-month files are kept; "The change only" stays paused (it reverses whatever the last file held).
    await noteQuickbooksExport(pool, acct, liberty, "2026-09-01", "month", { "sales:2026-09-05": { doc: "LIBE-S20260905" } });
    expect(await refusedBy(readQuickbooksExport(pool, acct, liberty, "2026-09-01"))).toBe("BM409:qb_paused");
    expect(await refusedBy(noteQuickbooksExport(pool, acct, liberty, "2026-09-01", "change", {}))).toBe("BM409:qb_paused");
    const page = await readQuickbooksPage(pool, acct, "2026-09-01");
    expect(page).toMatchObject({ sending_paused: false, change_files_paused: true });
    expect(page.locations[0]?.export).toMatchObject({ kind: "month", changed_after: [] });
  });

  it("sends a closed month only: not an old one that was never closed, not one still running", async () => {
    // Months close from January 2026 here, so December 2025 is old but was never closed.
    expect(await refusedBy(beginQuickbooksSend(pool, acct, liberty, "2025-12-01", "month"))).toBe("BM409:qb_month_open");
    await inspect.query("DELETE FROM bm.qb_sends WHERE tenant_id = $1 AND month = '2026-08-01'", [tenant]); // the worker test left one running
    const first = await beginQuickbooksSend(pool, acct, liberty, "2026-08-01", "month");
    expect(await refusedBy(beginQuickbooksSend(pool, acct, liberty, "2026-08-01", "month"))).toBe("BM409:qb_busy");
    // The database allows one running send per company and month, whatever the code does.
    await expect(inspect.query(`INSERT INTO bm.qb_sends (tenant_id, connection_id, location_id, month, kind) SELECT tenant_id, connection_id, location_id, month, kind
      FROM bm.qb_sends WHERE tenant_id = $1 AND id = $2`, [tenant, first.send_id])).rejects.toMatchObject({ code: "23505" });
    // One that stopped (over 15 minutes) is ended as failed, and a new one may start.
    await inspect.query("UPDATE bm.qb_sends SET started_at = clock_timestamp() - interval '20 minutes' WHERE tenant_id = $1 AND id = $2", [tenant, first.send_id]);
    const next = await beginQuickbooksSend(pool, acct, liberty, "2026-08-01", "month");
    expect(next.send_id).not.toBe(first.send_id);
    expect((await inspect.query<{ status: string; error: string }>("SELECT status, error FROM bm.qb_sends WHERE tenant_id = $1 AND id = $2", [tenant, first.send_id])).rows[0])
      .toEqual({ status: "failed", error: "The send stopped before it finished." });
    await endQuickbooksSend(pool, acct, liberty, next.send_id, false, {}, "test");
  });

  it("corrections wait for the accountant who was shown exactly that list", async () => {
    const hash = "b".repeat(64), other = "c".repeat(64);
    const run = await beginQuickbooksSend(pool, acct, liberty, "2026-08-01", "change");
    await noteQuickbooksPlan(pool, acct, liberty, run.send_id, hash, true);
    await endQuickbooksSend(pool, acct, liberty, run.send_id, false, { plan: { create: [], update: ["sales:2026-08-05"], remove: [], unchanged: 3 } }, "needs approval");
    expect(await quickbooksPlanShown(pool, acct, liberty, "2026-08-01", hash)).toBe(true);
    expect(await quickbooksPlanShown(pool, acct, liberty, "2026-08-01", other)).toBe(false);
    expect(await quickbooksPlanShown(pool, acct, liberty, "2026-09-01", hash)).toBe(false);
    expect(await refused(quickbooksPlanShown(pool, salesOnly, liberty, "2026-08-01", hash))).toBe("BM403");
    expect((await readQuickbooksPage(pool, acct, "2026-08-01")).locations[0]?.waiting).toMatchObject({ plan_hash: hash, automatic: false, plan: { update: ["sales:2026-08-05"] } });
    // It is good for an hour.
    await inspect.query("UPDATE bm.qb_sends SET finished_at = clock_timestamp() - interval '2 hours' WHERE tenant_id = $1 AND id = $2", [tenant, run.send_id]);
    expect(await quickbooksPlanShown(pool, acct, liberty, "2026-08-01", hash)).toBe(false);
    // Another accountant's send cannot stand in for his approval: only the plan's own sender counts.
    expect((await inspect.query("SELECT 1 FROM bm.qb_sends WHERE tenant_id = $1 AND id = $2 AND by_user IS NOT NULL AND needs_approval", [tenant, run.send_id])).rowCount).toBe(1);
  });

  it("the worker stops on corrections and does not try that month again", async () => {
    await inspect.query("UPDATE bm.qb_locations SET send_from = '2026-08-01' WHERE tenant_id = $1 AND location_id = $2", [tenant, liberty]);
    await inspect.query("DELETE FROM bm.qb_sends WHERE tenant_id = $1 AND month = '2026-08-01'", [tenant]);
    const due = (await readQuickbooksDue(workerPool)).find(d => d.location_id === liberty && d.month === "2026-08-01");
    expect(due).toBeDefined();
    const begun = await beginQuickbooksWorkerSend(workerPool, tenant, due?.connection_id ?? "", "2026-08-01");
    await noteQuickbooksWorkerPlan(workerPool, tenant, begun?.send_id ?? "", "d".repeat(64));
    await endQuickbooksWorkerSend(workerPool, tenant, begun?.send_id ?? "", false, { plan: { create: [], update: ["sales:2026-08-05"], remove: [], unchanged: 1 } }, "needs approval");
    await inspect.query("UPDATE bm.qb_sends SET started_at = clock_timestamp() - interval '7 hours' WHERE tenant_id = $1 AND id = $2", [tenant, begun?.send_id ?? ""]);
    expect((await readQuickbooksDue(workerPool)).filter(d => d.location_id === liberty && d.month === "2026-08-01")).toEqual([]);
    expect((await readQuickbooksPage(pool, acct, "2026-08-01")).locations[0]?.waiting).toMatchObject({ automatic: true, plan_hash: "d".repeat(64) });
  });

  it("a company the owner did not approve gets nothing, and withdrawing or changing the company stops sending", async () => {
    await inspect.query("DELETE FROM bm.qb_sends WHERE tenant_id = $1", [tenant]);
    const conn = (await inspect.query<{ id: string }>("SELECT id FROM bm.qb_connections WHERE tenant_id = $1 AND status = 'active'", [tenant])).rows[0]?.id ?? "";
    await withdrawQuickbooksApproval(pool, ownerSession, liberty);
    expect((await readQuickbooksPage(pool, acct, "2026-09-01")).locations[0]?.approval.approved).toBe(false);
    expect(await refusedBy(beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "month"))).toBe("BM409:qb_company_not_approved");
    expect((await readQuickbooksDue(workerPool)).filter(d => d.location_id === liberty)).toEqual([]);
    expect(await refusedBy(beginQuickbooksWorkerSend(workerPool, tenant, conn, "2026-09-01"))).toBe("BM409:qb_company_not_approved");
    await approveQuickbooksCompany(pool, ownerSession, liberty, "9130350");
    expect((await readQuickbooksDue(workerPool)).filter(d => d.location_id === liberty).length).toBeGreaterThan(0);
    // The accountant signs in to a different company: it is not the approved one.
    await saveQuickbooksConnection(pool, { sessionId: acct, locationId: liberty, environment: "sandbox", realmId: "777000111", company: "Another LLC",
      accessEnc: "v1.access-x", refreshEnc: "v1.refresh-x", accessExpires: new Date(Date.now() + 3600_000), refreshExpires: null });
    expect((await readQuickbooksPage(pool, acct, "2026-09-01")).locations[0]?.approval.approved).toBe(false);
    expect(await refusedBy(beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "month"))).toBe("BM409:qb_company_not_approved");
    expect((await readQuickbooksDue(workerPool)).filter(d => d.location_id === liberty)).toEqual([]);
    const page = await readQuickbooksOwner(pool, ownerSession);
    expect(page.locations.find(l => l.id === liberty)?.approval).toMatchObject({ approved: false, connected_realm: "777000111", approved_realm: "9130350" });
    // The same company again is the approved one only if the owner approved it; he approves what he sees.
    await approveQuickbooksCompany(pool, ownerSession, liberty, "777000111");
    expect((await readQuickbooksPage(pool, acct, "2026-09-01")).locations[0]?.approval).toMatchObject({ approved: true, approved_company: "Another LLC" });
  });

  it("disconnects: he or the owner; switching keys disconnects every company", async () => {
    expect((await readQuickbooksOwner(pool, ownerSession)).locations.find(l => l.id === liberty)?.connection).toMatchObject({ status: "active", company_name: "Another LLC" });
    const off = await disconnectQuickbooks(pool, acct, liberty);
    expect(off).toMatchObject({ refresh_enc: "v1.refresh-x", client_id: "ABcdef123456" });
    expect(await readQuickbooksKeys(pool, acct, liberty)).toBeNull();
    const kept = await inspect.query("SELECT access_enc, refresh_enc FROM bm.qb_connections WHERE tenant_id = $1", [tenant]);
    expect(kept.rows).toEqual([{ access_enc: null, refresh_enc: null }, { access_enc: null, refresh_enc: null }]);
    // Connect again, then the owner switches to real companies.
    const state = hex();
    await startQuickbooksConnect(pool, acct, liberty, state);
    await finishQuickbooksConnect(pool, acct, state);
    await saveQuickbooksConnection(pool, { sessionId: acct, locationId: liberty, environment: "sandbox", realmId: "9130350", company: null,
      accessEnc: "v1.access-two", refreshEnc: "v1.refresh-two", accessExpires: new Date(Date.now() + 3600_000), refreshExpires: null });
    const switched = await saveQuickbooksApp(pool, { sessionId: ownerSession, environment: "production", clientId: "ABcdef123456", secretEnc: null });
    expect(switched.revoke).toEqual([expect.objectContaining({ refresh_enc: "v1.refresh-two", environment: "sandbox" })]);
    expect(switched.page.locations.every(l => l.connection === null)).toBe(true);
    expect(await refused(ownerDisconnectQuickbooks(pool, acct, liberty))).toBe("BM403");
    expect((await ownerDisconnectQuickbooks(pool, ownerSession, liberty)).revoke).toBeNull();
  });
});
