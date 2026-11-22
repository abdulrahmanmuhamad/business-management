import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  beginQuickbooksSend, beginQuickbooksWorkerSend, createDatabasePool, createPayout, createTenantFoundation, disconnectQuickbooks, endQuickbooksSend,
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
/** Sending is paused by migration 173; these tests turn it back on to check the send routines themselves. */
async function sendingPaused(paused: boolean): Promise<void> {
  const c = await inspect.connect();
  try {
    await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
    await c.query("UPDATE bm.qb_switches SET sending_paused = $1, changed_at = clock_timestamp()", [paused]);
    await c.query("COMMIT");
  } finally { c.release(); }
}
afterAll(async () => { await sendingPaused(true); await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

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
  await sendingPaused(false);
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
    expect(await refused(beginQuickbooksSend(pool, acct, liberty, thisMonth, "month"))).toBe("BM409");
    const begun = await beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "month");
    expect(begun.entries).toEqual({});
    expect(await refused(beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "month"))).toBe("BM409");
    await saveQuickbooksEntry(pool, { sessionId: acct, locationId: liberty, connectionId: begun.connection_id, month: "2026-09-01", key: "sales:2026-09-05", qbId: "101", sync: "0", hash: "a".repeat(64) });
    await endQuickbooksSend(pool, acct, liberty, begun.send_id, true, { created: 1 }, null);
    const again = await beginQuickbooksSend(pool, acct, liberty, "2026-09-01", "change");
    expect(again.entries).toEqual({ "sales:2026-09-05": { qb_id: "101", sync_token: "0", hash: "a".repeat(64) } });
    await endQuickbooksSend(pool, acct, liberty, again.send_id, false, {}, "QuickBooks did not answer.");
    const page = await readQuickbooksPage(pool, acct, "2026-09-01");
    expect(page.locations[0]?.sends[0]).toMatchObject({ month: "2026-09-01", status: "failed", kind: "change", error: "QuickBooks did not answer." });
    const activity = await inspect.query<{ action: string; subject: string }>("SELECT action, subject FROM bm.accountant_activity WHERE tenant_id = $1 ORDER BY recorded_at", [tenant]);
    expect(activity.rows.map(r => `${r.action}: ${r.subject}`)).toEqual(["send: Connected QuickBooks · Liberty · Liberty Fuel LLC",
      "send: Sent to QuickBooks · September 2026 · Liberty", "send: QuickBooks send failed · September 2026 · Liberty · the change"]);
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
    expect(await readQuickbooksExport(pool, acct, liberty, "2026-09-01")).toBeNull();
    await noteQuickbooksExport(pool, acct, liberty, "2026-09-01", "month", { "sales:2026-09-05": { doc: "LIBE-S20260905" } });
    expect(await readQuickbooksExport(pool, acct, liberty, "2026-09-01")).toMatchObject({ entries: { "sales:2026-09-05": { doc: "LIBE-S20260905" } } });
    expect((await readQuickbooksPage(pool, acct, "2026-09-01")).locations[0]?.export).toMatchObject({ kind: "month", changed_after: [] });
  });

  it("disconnects: he or the owner; switching keys disconnects every company", async () => {
    expect((await readQuickbooksOwner(pool, ownerSession)).locations.find(l => l.id === liberty)?.connection).toMatchObject({ status: "active", company_name: "Liberty Fuel LLC" });
    const off = await disconnectQuickbooks(pool, acct, liberty);
    expect(off).toMatchObject({ refresh_enc: "v1.refresh-one", client_id: "ABcdef123456" });
    expect(await readQuickbooksKeys(pool, acct, liberty)).toBeNull();
    const kept = await inspect.query("SELECT access_enc, refresh_enc FROM bm.qb_connections WHERE tenant_id = $1", [tenant]);
    expect(kept.rows).toEqual([{ access_enc: null, refresh_enc: null }]);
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
