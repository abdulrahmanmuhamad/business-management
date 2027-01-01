import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addCashCategory, addTenantMembership, applyLocationOperationsPreset, assignLocation, changeMembership, correctPayout, correctSafeDrop, createDatabasePool, createLocation, createPayout, createSafeDrop, createTenantFoundation, getCashSettings, getPayout,
  inviteAccountant, provisionIdentity, provisionTenantPrimaryOwner, readAccountantPayouts, readAccountantSummary, readCashCategories, readCategoryEntries, readCategoryManager, readCategoryTotals, readQuickbooksSource,
  readTransactionsDay, redeemEnrollmentInvitation, removeCashCategory, renameCashCategory, saveQuickbooksSettings, setCashSettings, setCategoryManager, type PayoutPurpose, type SafeDropCategory
} from "@bm/database";
import { buildJournal, usedLines, type QbSource } from "@bm/integrations";

// Owner, 31 Dec 2026 (migration 293): categories a store adds for payouts and safe drops.
if (existsSync(".env")) process.loadEnvFile(".env");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? ""), admin = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const tenant = randomUUID(), entity = randomUUID(), A = randomUUID(), today = new Date().toISOString().slice(0, 10);
let B = "", ownerUser = "", owner = "", partner = "", manager = "", managerMember = "", employee = "", employeeMember = "", atm = "" as PayoutPurpose, fund = "" as SafeDropCategory;
const refused = (constraint: string) => expect.objectContaining({ constraint });

async function session(userId: string, selected: string | null = tenant, age = "0 minutes"): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp()-$5::interval,$4)`, [id, userId, randomUUID().replaceAll("-", ""), selected, age]);
  return id;
}
async function member(name: string, role: "manager" | "employee" | "partner") {
  const user = await provisionIdentity(pool, { email: `cat-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  if (role !== "partner") for (const at of role === "manager" ? [A, B] : [A]) {
    await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: at, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: at, membershipId: id, kind: role, includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  }
  return { id, user, session: await session(user) };
}
const at = (date = today) => `${date}T00:00:00Z`;
const pay = (purpose: PayoutPurpose, cents: string, more: object = {}, s = owner, loc = A) => createPayout(pool, { sessionId: s, locationId: loc, occurredAt: at(), shiftAssignmentId: null, method: "Cash", purpose,
  amount: { currency: "USD", minorUnits: cents }, idempotencyKey: randomUUID(), ...more });
const drop = (category: SafeDropCategory, cents: string, s = owner) => createSafeDrop(pool, { sessionId: s, locationId: A, occurredAt: at(), shiftAssignmentId: null, category, amount: { currency: "USD", minorUnits: cents },
  pncMachineId: null, evidenceIds: [], notes: "", idempotencyKey: randomUUID() });
const list = async (s = owner, loc = A) => readCashCategories(pool, { sessionId: s, locationId: loc });
const named = async (name: string, loc = A) => (await list(owner, loc)).items.find((item) => item.name === name);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: entity, locationId: A, tenantName: "Synthetic categories", legalEntityName: "Synthetic entity", locationName: "Synthetic station A",
    locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `cat-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  B = (await createLocation(pool, { sessionId: owner, legalEntityId: entity, name: "Synthetic station B", type: "gas_station", timezone: "UTC", businessDayCutoff: "00:00", currency: "USD",
    pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  partner = (await member("Pat Partner", "partner")).session;
  const m = await member("Dana Manager", "manager"); manager = m.session; managerMember = m.id;
  const e = await member("Omar Employee", "employee"); employee = e.session; employeeMember = e.id;
});
afterAll(async () => { await Promise.all([pool.end(), admin.end()]); });

describe("who may change categories", () => {
  it("starts with the standard ones, and the owner adds one at several stores at once", async () => {
    expect((await list()).items.map((item) => [item.kind, item.name, item.standard])).toEqual([["safe_drop", "PNC Safe", true], ["safe_drop", "Weekend Safe Drop", true], ["safe_drop", "1's and 5's", true],
      ["payout", "Vendor", true], ["payout", "Employee payment", true], ["payout", "Owner expense", true]]);
    const made = await addCashCategory(pool, { sessionId: owner, locationIds: [A, B], kind: "payout", name: "  ATM " });
    expect(made.added.map((item) => item.location_id).sort()).toEqual([A, B].sort());
    atm = made.added.find((item) => item.location_id === A)?.key as PayoutPurpose;
    expect(await named("ATM")).toMatchObject({ key: atm, kind: "payout", standard: false, changes: [{ action: "added", now: "ATM", by: "Olivia Owner" }] });
    expect((await named("ATM", B))?.key).not.toBe(atm);
    fund = (await addCashCategory(pool, { sessionId: partner, locationIds: [A], kind: "safe_drop", name: "Change fund" })).added[0]?.key as SafeDropCategory;
  });
  it("a manager only where the owner allows it, with a recent passkey for that; an employee never", async () => {
    const add = (s: string, locationIds: string[], name = "Propane refund") => addCashCategory(pool, { sessionId: s, locationIds, kind: "payout", name });
    await expect(add(manager, [A])).rejects.toEqual(refused("category_not_allowed"));
    await expect(renameCashCategory(pool, { sessionId: manager, locationId: A, key: atm, was: "ATM", name: "Cash machine" })).rejects.toEqual(refused("category_not_allowed"));
    await expect(removeCashCategory(pool, { sessionId: manager, locationId: A, key: atm, back: false })).rejects.toEqual(refused("category_not_allowed"));
    expect(await list(manager)).toMatchObject({ can_change: false, stores: [] });
    for (const s of [employee, randomUUID()]) { await expect(add(s, [A])).rejects.toBeTruthy(); await expect(list(s)).rejects.toBeTruthy(); }

    const right = { locationId: A, membershipId: managerMember };
    expect(await readCategoryManager(pool, { sessionId: owner, ...right })).toEqual({ can_edit: true, allowed: false });
    await expect(setCategoryManager(pool, { sessionId: manager, ...right, allowed: true })).rejects.toBeTruthy();
    await expect(setCategoryManager(pool, { sessionId: await session(ownerUser, tenant, "3 hours"), ...right, allowed: true })).rejects.toEqual(refused("passkey_step_up"));
    await expect(setCategoryManager(pool, { sessionId: owner, locationId: A, membershipId: employeeMember, allowed: true })).rejects.toBeTruthy();
    expect(await setCategoryManager(pool, { sessionId: owner, ...right, allowed: true })).toMatchObject({ allowed: true });
    // Every store picked needs the right: one without it adds nothing anywhere.
    await expect(add(manager, [A, B])).rejects.toEqual(refused("category_not_allowed"));
    expect(await named("Propane refund")).toBeUndefined();
    await add(manager, [A]);
    expect(await list(manager)).toMatchObject({ can_change: true, stores: [{ id: A }] });
  });
  it("one name once per kind and store, 1 to 40 characters", async () => {
    const add = (name: string, kind: "payout" | "safe_drop" = "payout") => addCashCategory(pool, { sessionId: owner, locationIds: [A], kind, name });
    for (const name of ["atm", "VENDOR", "Employee payment"]) await expect(add(name)).rejects.toEqual(refused("category_name_taken"));
    for (const name of ["", "  ", "x".repeat(41), "<b>x</b>"]) await expect(add(name)).rejects.toEqual(refused("category_name"));
    await expect(renameCashCategory(pool, { sessionId: owner, locationId: A, key: fund, was: "Change fund", name: "pnc safe" })).rejects.toEqual(refused("category_name_taken"));
  });
});

describe("entries", () => {
  it("are recorded with an added category by anyone who may record, and count in the totals", async () => {
    await pay(atm, "200000"); await pay(atm, "5000", { method: "Check", checkNumber: "77" }, manager); await pay("Owner Expense", "1000"); await pay("Vendor", "3000", { vendor: { kind: "other", otherName: "Ice" }, invoiceNumber: "1" });
    await drop(fund, "30000"); await drop("PNC Safe", "70000"); await drop("Reg Safe", "500");
    const day = await readTransactionsDay(pool, { sessionId: owner, locationId: A, businessDate: today, part: "payouts" });
    expect(day.entries.filter((entry) => entry.purpose === atm).map((entry) => [entry.category_name, entry.amount?.minor_units])).toEqual(expect.arrayContaining([["ATM", "200000"], ["ATM", "5000"]]));
    const t = await readCategoryTotals(pool, { sessionId: owner, locationId: A, from: null, through: null });
    expect(t).toMatchObject({ from: today, through: today, today, can_change: true, safe_drops_cents: 100500, payouts_cents: 209000, ebt_cents: null });
    expect(t.items.filter((item) => item.entries > 0).map((item) => [item.name, item.entries, item.cents])).toEqual([["PNC Safe", 1, 70000], ["Weekend Safe Drop", 1, 500], ["Change fund", 1, 30000], ["Vendor", 1, 3000], ["Owner expense", 1, 1000], ["ATM", 2, 205000]]);
    const e = await readCategoryEntries(pool, { sessionId: manager, locationId: A, key: atm, from: today, through: today, skip: 0 });
    expect(e).toMatchObject({ name: "ATM", kind: "payout", hidden: false, entries: 2, cents: 205000 });
    expect(e.items.map((item) => [item.cents, item.method, item.by]).sort()).toEqual([[200000, "Cash", "Olivia Owner"], [5000, "Check", "Dana Manager"]].sort());
    await expect(readCategoryTotals(pool, { sessionId: employee, locationId: A, from: null, through: null })).rejects.toBeTruthy();
    await expect(readCategoryTotals(pool, { sessionId: owner, locationId: A, from: today, through: "2020-01-01" })).rejects.toEqual(refused("category_period"));
  });
  it("never another store's category, the other kind's, or one that does not exist", async () => {
    const theirs = (await named("ATM", B))?.key as PayoutPurpose;
    for (const key of [theirs, fund as PayoutPurpose, `cat:${randomUUID()}` as PayoutPurpose]) await expect(pay(key, "100")).rejects.toEqual(refused("entry_category_missing"));
    await expect(drop(atm as SafeDropCategory, "100")).rejects.toEqual(refused("entry_category_missing"));
    expect(() => pay("Anything" as PayoutPurpose, "100")).toThrow(TypeError);
  });
  it("can move to another category, and an added safe drop never lands on a PNC report", async () => {
    const made = await drop("Liquid Cash", "900");
    const moved = await correctSafeDrop(pool, { sessionId: owner, locationId: A, recordId: made.id, expectedVersion: made.version, occurredAt: at(), category: fund, amount: { currency: "USD", minorUnits: "900" }, pncMachineId: null, evidenceIds: [], notes: "", idempotencyKey: randomUUID() });
    expect(moved.safeDrop.category).toBe(fund);
    const row = (await readTransactionsDay(pool, { sessionId: owner, locationId: A, businessDate: today, part: "safe_drops" })).entries.find((entry) => entry.id === made.id);
    expect(row).toMatchObject({ category: fund, category_name: "Change fund", pnc_day: null });
  });
});

describe("rename, remove, bring back", () => {
  it("a new name shows on old entries, at this store only, and the change is kept", async () => {
    await renameCashCategory(pool, { sessionId: owner, locationId: A, key: atm, was: "ATM", name: "Cash machine" });
    await expect(renameCashCategory(pool, { sessionId: owner, locationId: A, key: atm, was: "ATM", name: "Other" })).rejects.toEqual(refused("category_changed"));
    expect((await readCategoryEntries(pool, { sessionId: owner, locationId: A, key: atm, from: null, through: null, skip: 0 }))).toMatchObject({ name: "Cash machine", entries: 2 });
    expect((await named("Cash machine"))?.changes).toMatchObject([{ action: "renamed", was: "ATM", now: "Cash machine", by: "Olivia Owner" }, { action: "added" }]);
    expect(await named("ATM", B)).toBeDefined();
  });
  it("standard ones are renamed and never removed; the alert amount stays", async () => {
    const before = await getCashSettings(pool, { sessionId: owner, locationId: A });
    await renameCashCategory(pool, { sessionId: owner, locationId: A, key: "Reg Safe", was: "Weekend Safe Drop", name: "Weekend money" });
    await renameCashCategory(pool, { sessionId: owner, locationId: A, key: "Owner Expense", was: "Owner expense", name: "House" });
    const after = await getCashSettings(pool, { sessionId: employee, locationId: A });
    expect(after.labels).toMatchObject({ pnc_safe: "PNC Safe", reg_safe: "Weekend money", vendor: "Vendor", owner_expense: "House", added: expect.arrayContaining([{ key: atm, kind: "payout", name: "Cash machine", removed: false }]) as unknown });
    const settings = await getCashSettings(pool, { sessionId: owner, locationId: A });
    expect([settings.alert_enabled, settings.alert_over_minor_units]).toEqual([before.alert_enabled, before.alert_over_minor_units]);
    expect((await named("Weekend money"))?.changes).toMatchObject([{ action: "renamed", was: "Weekend Safe Drop", now: "Weekend money" }]);
    await expect(removeCashCategory(pool, { sessionId: owner, locationId: A, key: "Vendor", back: false })).rejects.toEqual(refused("category_missing"));
  });
  it("the older settings form needs the same right for a name, not for the alert", async () => {
    await setCategoryManager(pool, { sessionId: owner, locationId: A, membershipId: managerMember, allowed: false });
    const now = await getCashSettings(pool, { sessionId: manager, locationId: A });
    const save = (reg: string, version: number) => setCashSettings(pool, { sessionId: manager, locationId: A, alertOverMinorUnits: "50000", pncSafeLabel: null, regSafeLabel: reg, liquidCashLabel: null, expectedVersion: version });
    await expect(save("Mine", now.version)).rejects.toEqual(refused("category_not_allowed"));
    await save("Weekend money", now.version);
    expect(await getCashSettings(pool, { sessionId: owner, locationId: A })).toMatchObject({ alert_over_minor_units: "50000", labels: { reg_safe: "Weekend money" } });
    await setCategoryManager(pool, { sessionId: owner, locationId: A, membershipId: managerMember, allowed: true });
  });
  it("a removed one takes no new entry, keeps the old ones, and can come back", async () => {
    await removeCashCategory(pool, { sessionId: manager, locationId: A, key: atm, back: false });
    await expect(pay(atm, "100")).rejects.toEqual(refused("entry_category_removed"));
    const gone = await named("Cash machine");
    expect(gone).toMatchObject({ removed_by: "Dana Manager", changes: [{ action: "removed", by: "Dana Manager" }, {}, {}] });
    expect((await readCategoryTotals(pool, { sessionId: owner, locationId: A, from: null, through: null })).items.find((item) => item.key === atm)).toMatchObject({ removed: true, entries: 2, cents: 205000 });
    // An entry that has it already can still be corrected.
    const entry = (await readCategoryEntries(pool, { sessionId: owner, locationId: A, key: atm, from: null, through: null, skip: 0 })).items.find((item) => item.cents === 200000), record = await getPayout(pool, { sessionId: owner, locationId: A, recordId: entry?.id ?? "" });
    if (record === null) throw new Error("no payout");
    await correctPayout(pool, { sessionId: owner, locationId: A, recordId: record.id, expectedVersion: record.version, occurredAt: at(), method: "Cash", purpose: atm, amount: { currency: "USD", minorUnits: "190000" }, evidenceIds: [], notes: "", idempotencyKey: randomUUID() });
    // Its name is free meanwhile; then it cannot come back beside the new one.
    const other = (await addCashCategory(pool, { sessionId: owner, locationIds: [A], kind: "payout", name: "Cash machine" })).added[0]?.key ?? "";
    await expect(removeCashCategory(pool, { sessionId: owner, locationId: A, key: atm, back: true })).rejects.toEqual(refused("category_name_taken"));
    await renameCashCategory(pool, { sessionId: owner, locationId: A, key: other, was: "Cash machine", name: "Second machine" });
    await removeCashCategory(pool, { sessionId: owner, locationId: A, key: atm, back: true });
    await pay(atm, "100");
    expect((await named("Cash machine"))?.changes[0]).toMatchObject({ action: "restored", by: "Olivia Owner" });
  });
  it("the right ends with the manager's role", async () => {
    const other = await member("Mona Manager", "manager");
    await setCategoryManager(pool, { sessionId: owner, locationId: A, membershipId: other.id, allowed: true });
    const version = Number((await admin.query<{ version: string }>("SELECT version::text FROM bm.tenant_memberships WHERE id=$1", [other.id])).rows[0]?.version ?? "1");
    await changeMembership(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: other.id, expectedVersion: version, role: "employee", status: "active", idempotencyKey: randomUUID() });
    expect((await admin.query("SELECT 1 FROM bm.category_managers WHERE membership_id=$1", [other.id])).rowCount).toBe(0);
  });
});

describe("accountant and QuickBooks", () => {
  it("money out shows each added category, and QuickBooks gives it its own account", async () => {
    const email = `cat-acct-${randomUUID()}@example.test`;
    const invited = await inviteAccountant(pool, { sessionId: owner, email, expiresInHours: 24, idempotencyKey: randomUUID(), scope: { legal_entities: [entity], locations: [], areas: ["sales", "payouts"], show_pay_rates: false, ends_on: null } });
    const id = (await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [email])).rows[0]?.id ?? "", acct = await session(id, null);
    await redeemEnrollmentInvitation(pool, acct, invited.secret, randomUUID());
    const summary = (await readAccountantSummary(pool, { sessionId: acct, place: `loc:${A}`, from: today, through: today })).by_location[A]?.payouts;
    expect(summary).toMatchObject({ vendors: 3000, owner: 1000, count: 5, added: [{ key: atm, name: "Cash machine", cents: 195100 }] });
    const rows = (await readAccountantPayouts(pool, { sessionId: acct, place: `loc:${A}`, from: today, through: today })).items;
    expect(rows.filter((row) => row.purpose === atm).map((row) => [row.category_name, row.paid_to])).toEqual(Array.from({ length: 3 }, () => ["Cash machine", "Cash machine"]));

    const source = await readQuickbooksSource(pool, acct, A, today, today) as unknown as QbSource, key = `category:${atm.slice(4)}`;
    expect(usedLines(source).find((line) => line.key === key)).toMatchObject({ label: "Cash machine", side: "Debit" });
    expect(buildJournal(source, { entry_per: "day", accounts: {} }).needed).toContainEqual({ key, label: "Cash machine" });
    const saved = await saveQuickbooksSettings(pool, { sessionId: acct, locationId: A, entryPer: "day", autoSend: false, accounts: { [key]: { name: "ATM cash" }, vendor_payouts: { name: "Purchases" }, owner_expense: { name: "Draw" }, paid_cash: { name: "Till" }, paid_check: { name: "Checking" } } });
    const journal = buildJournal(source, { entry_per: "day", accounts: saved.settings?.accounts ?? {} });
    expect(journal.needed).toEqual([]);
    expect(journal.entries.flatMap((entry) => entry.lines).filter((line) => line.key === key).reduce((sum, line) => sum + line.cents, 0)).toBe(195100);
  });
  it("the day report lists them by name, inside the totals", async () => {
    const client = await admin.connect();
    try {
      await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor");
      const day = (await client.query<{ r: { safe_drops: Record<string, unknown>; payouts: Record<string, unknown> } }>("SELECT bm.reporting_day($1,NULL,$2,$3::date,$4::jsonb) r", [owner, A, today, JSON.stringify({ tenant_id: tenant, payroll: true, sales: true })])).rows[0]?.r;
      expect(day?.payouts).toMatchObject({ categories: { "Cash machine": { minor_units: "195100" } }, total: { minor_units: "199100" } });
      expect(day?.safe_drops).toMatchObject({ categories: { "Change fund": { minor_units: "30900" } }, total: { minor_units: "101400" } });
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
});
