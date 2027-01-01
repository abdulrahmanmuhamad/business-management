import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDatabasePool, createPayout, createTenantFoundation, inviteAccountant, markAccountantChangesSeen, markAccountantChangesUnseen, noteAccountantDownload, provisionIdentity,
  provisionTenantPrimaryOwner, readAccountantChangeList, readAccountantChangePage, readAccountantFuel, readAccountantPayouts, readAccountantPhoto, readAccountantSales,
  readAccountantSummary, readAccountantUnseen, redeemEnrollmentInvitation, saveVendor, type AccountantArea
} from "@bm/database";

// Owner, 20 Nov 2026: the accountant's pages (migration 170). Only the places and areas the owner allowed.
if (existsSync(".env")) process.loadEnvFile(".env");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

const tenant = randomUUID(), llcA = randomUUID(), llcB = randomUUID(), liberty = randomUUID(), park = randomUUID(), dolfield = randomUUID();
const month = { from: "2026-09-01", through: "2026-09-30" };
let owner = "", ownerSession = "", ownerMembership = "", full = "", narrow = "", changeId = "";

async function session(userId: string, selected: string | null): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), selected]);
  return id;
}
async function accountant(areas: AccountantArea[]): Promise<string> {
  const email = `acct-pages-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: ownerSession, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [llcA], locations: [], areas, show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [email]);
  const id = await session(user.rows[0]?.id ?? "", null);
  await redeemEnrollmentInvitation(pool, id, invited.secret, randomUUID());
  return id;
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return (caught as { code?: string }).code; }
  return undefined;
}
const dayReport = (loc: string, date: string, v: { merch: number; fuel: number; taxes: number }, review = "saved") => inspect.query(
  `INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
   VALUES ($1,$2,'day',$3,$4,$5,'read',$6,$7)`, [tenant, loc, date, owner, ownerMembership,
    JSON.stringify({ total_sales: v.merch + v.fuel + v.taxes, fuel_sales: v.fuel, merch_sales: v.merch, taxes: v.taxes, discounts: 0, payment_out: 0, grades: [] }), review]);
const sold = (loc: string, date: string, product: string, gallons: number) => inspect.query(
  "INSERT INTO bm.fuel_ledger_days (tenant_id,location_id,business_date,product,sold,updated_by) VALUES ($1,$2,$3,$4,$5,$6)", [tenant, loc, date, product, gallons, owner]);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llcA, locationId: liberty, tenantName: "Synthetic accountant pages", legalEntityName: "LLC A [pages]",
    locationName: "Liberty", locationType: "gas_station", timezone: "America/New_York", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  await inspect.query("INSERT INTO bm.legal_entities (tenant_id,id,name) VALUES ($1,$2,'LLC B [pages]')", [tenant, llcB]);
  for (const [id, entity, name] of [[park, llcA, "Park"], [dolfield, llcB, "Dolfield"]] as const) {
    await inspect.query(`INSERT INTO bm.locations (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
      VALUES ($1,$2,$3,$4,'gas_station','America/New_York','USD',2,'22:00','00:00')`, [tenant, id, entity, name]);
  }
  owner = await provisionIdentity(pool, { email: `acct-pages-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  ownerMembership = await provisionTenantPrimaryOwner(pool, tenant, owner);
  ownerSession = await session(owner, tenant);
  full = await accountant(["sales", "fuel", "payouts", "receipts", "cash", "lottery_ebt"]);
  narrow = await accountant(["fuel"]);

  // Liberty buys and sells; Park earns a commission ($0.0800 regular, $0.1000 premium); Dolfield is not his.
  await inspect.query("INSERT INTO bm.fuel_earning_models (tenant_id,location_id,starts_on,model,set_by) VALUES ($1,$2,'2026-01-01','commission',$3)", [tenant, park, owner]);
  await inspect.query(`INSERT INTO bm.fuel_commission_rates (tenant_id,location_id,product,starts_on,rate_e4,set_by)
    VALUES ($1,$2,'regular','2026-01-01',800,$3), ($1,$2,'premium','2026-01-01',1000,$3), ($1,$2,'regular','2026-09-16',900,$3)`, [tenant, park, owner]);
  await dayReport(liberty, "2026-09-01", { merch: 100000, fuel: 300000, taxes: 6000 });
  await dayReport(liberty, "2026-09-02", { merch: 50000, fuel: 150000, taxes: 3000 }, "fixed");
  await dayReport(liberty, "2026-09-03", { merch: 99999, fuel: 99999, taxes: 999 }, "flagged");
  await dayReport(park, "2026-09-01", { merch: 40000, fuel: 999999, taxes: 2000 });
  await dayReport(dolfield, "2026-09-01", { merch: 777777, fuel: 0, taxes: 0 });
  await sold(liberty, "2026-09-01", "regular", 1000);
  await sold(liberty, "2026-09-01", "premium", 200);
  await sold(park, "2026-09-01", "regular", 1000);
  await sold(park, "2026-09-20", "regular", 500);
  await sold(park, "2026-09-01", "premium", 300);

  // Two deliveries at Liberty: one with its invoice cost, one still missing it.
  const withCost = randomUUID(), missing = randomUUID();
  for (const record of [withCost, missing]) {
    await inspect.query(`INSERT INTO bm.fuel_ledger_deliveries (tenant_id,id,location_id,business_date,product,gross,net,created_by,updated_by,record_id)
      VALUES ($1,$2,$3,'2026-09-05','regular',6000,6000,$4,$4,$5)`, [tenant, randomUUID(), liberty, owner, record]);
  }
  await inspect.query(`UPDATE bm.fuel_delivery_invoices SET cost_state='saved', supplier='Howard Energy', invoice_number='2713017', total_cents=1786620,
      lines=$3::jsonb WHERE tenant_id=$1 AND record_id=$2`, [tenant, withCost, JSON.stringify([
    { kind: "fuel", product: "regular", gallons_e3: 6000000, price_e6: 2420500, amount_cents: 1452300 },
    { kind: "tax", label: "MD motor fuel tax", gallons_e3: 6000000, price_e6: 466000, amount_cents: 279600 },
    { kind: "tax", label: "Federal excise tax", gallons_e3: 6000000, price_e6: 90000, amount_cents: 54720 }])]);

  // Payouts at Liberty and at Dolfield (not his).
  const vendor = (await saveVendor(pool, { sessionId: ownerSession, vendorId: null, name: "Maintenance", locationIds: [liberty, dolfield], joinExisting: false, key: randomUUID() })).vendor;
  // Postgres 18 (CI) runs a deferred check as the role that queued it; Postgres 16 (local) runs it at COMMIT as bm_app,
  // which may not read the payout tables. On older servers, give the deferred check functions Postgres 18's behaviour.
  const version = await inspect.query<{ v: number }>("SELECT current_setting('server_version_num')::integer v");
  if ((version.rows[0]?.v ?? 180000) < 180000) {
    const c = await inspect.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
      const fns = await c.query<{ f: string }>(`SELECT DISTINCT t.tgfoid::regprocedure::text f FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tginitdeferred AND NOT p.prosecdef AND pg_get_userbyid(p.proowner) = 'bm_queue_executor'`);
      for (const row of fns.rows) await c.query(`ALTER FUNCTION ${row.f} SECURITY DEFINER`);
      await c.query("COMMIT");
    } finally { c.release(); }
  }
  const pay = (loc: string, cents: string, more: object) => createPayout(pool, { sessionId: ownerSession, locationId: loc, occurredAt: "2026-09-22T12:00:00-04:00",
    shiftAssignmentId: null, method: "Cash", purpose: "Vendor", amount: { currency: "USD", minorUnits: cents }, idempotencyKey: randomUUID(), ...more });
  await pay(liberty, "142000", { method: "Check", checkNumber: "1184", vendor: { kind: "permanent", vendorId: vendor.id }, invoiceNumber: "INV-20817", notes: "Fixed pump 3 nozzle" });
  await pay(liberty, "9600", { vendor: { kind: "other", otherName: "Ice Express" }, invoiceNumber: "4471" });
  await pay(liberty, "18000", { purpose: "Owner Expense" });
  await pay(dolfield, "64000", { vendor: { kind: "permanent", vendorId: vendor.id }, invoiceNumber: "MW-118" });

  // EBT and a change made after September closed (inserted as the guard would write it).
  await inspect.query(`INSERT INTO bm.ebt_entries (tenant_id,id,location_id,business_date,position,shift_label,amount_cents,created_by,updated_by)
    VALUES ($1,$2,$3,'2026-09-04',1,'Morning',1500,$4,$4)`, [tenant, randomUUID(), liberty, owner]);
  changeId = randomUUID();
  await inspect.query(`INSERT INTO bm.closed_month_changes (tenant_id,id,location_id,month,business_date,area,record_type,record_id,operation,actor_id,before,after,changed_at)
    VALUES ($1,$2,$3,'2026-09-01','2026-09-04','lottery_ebt','ebt_entries',$4,'UPDATE',$5,$6,$7, clock_timestamp() - interval '1 minute')`,
    [tenant, changeId, liberty, randomUUID(), owner, JSON.stringify({ amount_cents: 1000, shift_label: "Morning", status: "active" }),
      JSON.stringify({ amount_cents: 1500, shift_label: "Morning", status: "active" })]);
});

describe("accountant summary", () => {
  it("puts his locations side by side, and only them", async () => {
    const s = await readAccountantSummary(pool, { sessionId: full, place: "all", ...month });
    expect(s.locations.map(l => l.name)).toEqual(["Liberty", "Park"]);
    const lib = s.by_location[liberty], pk = s.by_location[park];
    // Flagged reports are not counted; the days without a checked report make the sales incomplete.
    expect(lib?.sales).toMatchObject({ inside: 150000, gas: 450000, taxes: 9000, commission: 0, counted: 2, incomplete: 28 });
    expect(lib?.sales?.missing_days[0]).toBe("2026-09-03");
    // Park earns a commission: no gas sales $, gallons x rate per day (the rate changed on the 16th).
    expect(pk?.models).toEqual(["commission"]);
    expect(pk?.sales).toMatchObject({ inside: 40000, gas: 0, taxes: 2000, commission: 1000 * 8 + 500 * 9 + 300 * 10 });
    expect(lib?.gallons).toEqual({ regular: 1000, premium: 200 });
    expect(lib?.fuel).toEqual({ bought: 1786620, fuel: 1452300, taxes: 334320, deliveries: 2, missing: 1 });
    // No Employee pay switch: no Employee pay total (migration 173).
    expect(lib?.payouts).toEqual({ vendors: 151600, owner: 18000, count: 3, added: [] });
    expect(lib?.ebt).toBe(1500);
    expect(lib?.cash).toMatchObject({ safe_drops: 0, short_over: 0, transfers: 0 });
    expect(s.month).toMatchObject({ month: "2026-09-01", downloaded_at: null, after_download: [] });
  });

  it("leaves out areas that are off, and refuses places he may not see", async () => {
    const s = await readAccountantSummary(pool, { sessionId: narrow, place: "all", ...month });
    expect(s.by_location[liberty]?.sales).toBeUndefined();
    expect(s.by_location[liberty]?.payouts).toBeUndefined();
    expect(s.by_location[liberty]?.gallons).toEqual({ regular: 1000, premium: 200 });
    expect(await refused(readAccountantSummary(pool, { sessionId: full, place: `loc:${dolfield}`, ...month }))).toBe("BM404");
    expect(await refused(readAccountantSummary(pool, { sessionId: full, place: `llc:${llcB}`, ...month }))).toBe("BM404");
    expect(await refused(readAccountantPayouts(pool, { sessionId: narrow, place: "all", ...month }))).toBe("BM403");
    expect(await refused(readAccountantSales(pool, { sessionId: narrow, place: "all", ...month }))).toBe("BM403");
    expect(await refused(readAccountantSummary(pool, { sessionId: ownerSession, place: "all", ...month }))).toBe("BM403");
    expect(await refused(readAccountantSummary(pool, { sessionId: full, place: "all", from: "2025-01-01", through: "2026-09-30" }))).toBe("BM422");
    const one = await readAccountantSummary(pool, { sessionId: full, place: `loc:${park}`, ...month });
    expect(one.locations.map(l => l.id)).toEqual([park]);
  });
});

describe("accountant detail pages", () => {
  it("sales: each day with its status", async () => {
    const s = await readAccountantSales(pool, { sessionId: full, place: `loc:${liberty}`, ...month });
    expect(s.days).toHaveLength(30);
    expect(s.days[0]).toMatchObject({ date: "2026-09-01", status: "counted", inside: 100000, gas: 300000, taxes: 6000, commission: null });
    expect(s.days[2]).toMatchObject({ status: "waiting", inside: null });
    expect(s.days[3]).toMatchObject({ status: "missing" });
    const p = await readAccountantSales(pool, { sessionId: full, place: `loc:${park}`, ...month });
    expect(p.days[0]).toMatchObject({ model: "commission", gas: null, commission: 1000 * 8 + 300 * 10 });
  });

  it("fuel: buy-and-sell deliveries with their invoice, commission lines per rate", async () => {
    const f = await readAccountantFuel(pool, { sessionId: full, place: "all", ...month });
    const lib = f.stations.find(s => s.location_id === liberty), pk = f.stations.find(s => s.location_id === park);
    expect(lib).toMatchObject({ models: ["buy_sell"], buy_sell_gallons: 1200, gas_sales: 450000, commission: [] });
    expect(pk?.commission.map(k => [k.product, k.rate_e4, k.gallons, k.cents])).toEqual([["regular", 800, 1000, 8000], ["regular", 900, 500, 4500], ["premium", 1000, 300, 3000]]);
    expect(f.deliveries).toHaveLength(2);
    const saved = f.deliveries.find(d => d.cost === "saved");
    expect(saved).toMatchObject({ supplier: "Howard Energy", invoice_number: "2713017", total_cents: 1786620, gallons: { regular: 6000 } });
    expect(saved?.lines).toHaveLength(3);
    // Without the Sales switch, no gas sales $.
    const n = await readAccountantFuel(pool, { sessionId: narrow, place: "all", ...month });
    expect(n.stations.find(s => s.location_id === liberty)?.gas_sales).toBeNull();
    expect(n.photos_allowed).toBe(false);
  });

  it("payouts: every payout at his locations, and paid per vendor this year", async () => {
    const p = await readAccountantPayouts(pool, { sessionId: full, place: "all", ...month });
    expect(p.items).toHaveLength(3);
    expect(p.items.find(i => i.invoice_number === "INV-20817")).toMatchObject({ paid_to: "Maintenance", method: "Check", check_number: "1184",
      note: "Fixed pump 3 nozzle", amount_cents: 142000, recorded_by: "Owner", photos: [], change: null });
    expect(p.items.find(i => i.purpose === "Owner Expense")?.paid_to).toBe("Owner");
    expect(p.vendors_year).toEqual([{ name: "Maintenance", other: false, cents: 142000, payouts: 1 }, { name: "Ice Express", other: true, cents: 9600, payouts: 1 }]);
    expect(await readAccountantPhoto(pool, full, randomUUID())).toBeNull();
  });
});

describe("changes and downloads", () => {
  it("lists changes he has not seen, and marks them as seen", async () => {
    expect(await readAccountantUnseen(pool, full)).toBe(1);
    const list = await readAccountantChangeList(pool, full, true);
    expect(list).toMatchObject({ all: 1, unseen: 1 });
    expect(list.items[0]).toMatchObject({ id: changeId, location: "Liberty", label: "EBT · Morning", before: "Amount $10.00", after: "Amount $15.00",
      effect: "EBT +$5.00", who: "Owner", seen: false });
    // The fuel-only accountant does not see an EBT change.
    expect(await readAccountantUnseen(pool, narrow)).toBe(0);
    expect(await markAccountantChangesSeen(pool, narrow, [changeId])).toEqual({ marked: 0 });
    expect(await markAccountantChangesSeen(pool, full, [changeId])).toEqual({ marked: 1 });
    expect(await readAccountantUnseen(pool, full)).toBe(0);
    expect((await readAccountantChangeList(pool, full, true)).items).toEqual([]);
    expect((await readAccountantChangeList(pool, full, false)).items[0]?.seen).toBe(true);
  });

  it("a change after his download shows as changed after the download", async () => {
    await noteAccountantDownload(pool, { sessionId: full, file: "month", place: "all", ...month, label: "September 2026 · All my locations" });
    let s = await readAccountantSummary(pool, { sessionId: full, place: "all", ...month });
    expect(s.month?.downloaded_at).not.toBeNull();
    expect(s.month?.after_download).toEqual([]);
    await inspect.query(`INSERT INTO bm.closed_month_changes (tenant_id,id,location_id,month,business_date,area,record_type,record_id,operation,actor_id,before,after,changed_at)
      VALUES ($1,gen_random_uuid(),$2,'2026-09-01','2026-09-04','lottery_ebt','ebt_entries',$3,'UPDATE',$4,$5,$6, clock_timestamp() + interval '2 seconds')`,
      [tenant, liberty, randomUUID(), owner, JSON.stringify({ amount_cents: 1500, status: "active" }), JSON.stringify({ amount_cents: 1200, status: "active" })]);
    s = await readAccountantSummary(pool, { sessionId: full, place: "all", ...month });
    expect(s.month?.after_download.map(c => c.effect)).toEqual(["EBT −$3.00"]);
    const activity = await inspect.query<{ subject: string }>("SELECT subject FROM bm.accountant_activity WHERE tenant_id = $1 AND action = 'download'", [tenant]);
    expect(activity.rows.map(r => r.subject)).toEqual(["September 2026 · All my locations"]);
    // A download of a file whose area is off is refused.
    expect(await refused(noteAccountantDownload(pool, { sessionId: narrow, file: "payouts", place: "all", ...month, label: "Payouts" }))).toBe("BM403");
  });

  it("pages through every change, newest first, and marks one unread again (Codex NTF-05)", async () => {
    // Five more changes; two share the same time (the id breaks the tie).
    const at = "2026-11-24T12:00:00.123456Z";
    for (const offset of ["0", "0", "-1 second", "-2 seconds", "-3 seconds"]) {
      await inspect.query(`INSERT INTO bm.closed_month_changes (tenant_id,id,location_id,month,business_date,area,record_type,record_id,operation,actor_id,before,after,changed_at)
        VALUES ($1,gen_random_uuid(),$2,'2026-09-01','2026-09-04','lottery_ebt','ebt_entries',$3,'UPDATE',$4,$5,$6, $7::timestamptz + $8::interval)`,
        [tenant, liberty, randomUUID(), owner, JSON.stringify({ amount_cents: 100, status: "active" }), JSON.stringify({ amount_cents: 200, status: "active" }), at, offset]);
    }
    const everything = await readAccountantChangeList(pool, full, false);
    const seen: string[] = [];
    let before: { at: string; id: string } | undefined, pages = 0;
    for (;;) {
      const page = await readAccountantChangePage(pool, { sessionId: full, unseen: false, limit: 2, ...(before ? { before } : {}) });
      expect(page.all).toBe(everything.all);
      seen.push(...page.items.map(c => c.id)); pages += 1;
      if (page.next === null) break;
      before = page.next;
    }
    // Each change once (the old list doesn't order same-time changes, so compare as sets).
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual(everything.items.map(c => c.id).sort());
    expect(pages).toBe(Math.ceil(everything.all / 2));
    // Read, then unread again; another accountant's marks can't be undone from here, and he can't unmark what he can't see.
    expect(await markAccountantChangesSeen(pool, full, [changeId])).toMatchObject({ marked: expect.any(Number) as number });
    const before1 = await readAccountantUnseen(pool, full);
    expect(await markAccountantChangesUnseen(pool, narrow, [changeId])).toEqual({ unmarked: 0 });
    expect(await markAccountantChangesUnseen(pool, full, [changeId])).toEqual({ unmarked: 1 });
    expect(await readAccountantUnseen(pool, full)).toBe(before1 + 1);
    expect((await readAccountantChangePage(pool, { sessionId: full, unseen: true })).items.map(c => c.id)).toContain(changeId);
  });
});
