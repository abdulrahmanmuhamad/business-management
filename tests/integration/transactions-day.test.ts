import * as db from "@bm/database";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pncFixture } from "../support/pnc-ingestion-fixture.js";

// Owner, 19 Dec 2026 (migration 275): the Daily transactions page reads one business day, whole.
if (existsSync(".env")) process.loadEnvFile(".env");
const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker = db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => {
  try { while ((await db.processOnePncFoundationJob(worker)).status !== "idle") { /* drain this suite's capture jobs */ } }
  finally { await Promise.all([runtime.end(), inspector.end(), worker.end()]); }
});

let f: Awaited<ReturnType<typeof pncFixture>>, today = "", day = "";
const people: Record<string, { session: string; membership: string; assignment: string }> = {};
const who = (name: string) => { const found = people[name]; if (found === undefined) throw new Error(`No ${name}`); return found; };
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const at = async (date: string, time: string) => (await inspector.query<{ at: Date }>("SELECT (($1::date + $2::time) AT TIME ZONE 'America/New_York') AS at", [date, time])).rows[0]?.at.toISOString() ?? "";
async function asExecutor(sql: string, values: readonly unknown[]): Promise<string> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN"); await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]); await client.query("SET LOCAL ROLE bm_queue_executor");
    const id = (await client.query<{ id: string }>(sql, [...values])).rows[0]?.id ?? ""; await client.query("COMMIT"); return id;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function person(name: string, role: "manager" | "employee") {
  const user = await db.provisionIdentity(runtime, { email: `day-${randomUUID()}@example.test`, name, emailVerified: true });
  const membership = await db.addTenantMembership(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await db.assignLocation(runtime, { tenantId: f.tenant, actorUserId: f.actor, membershipId: membership, locationId: f.location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  await db.applyLocationOperationsPreset(runtime, { sessionId: f.sessionId, locationId: f.location, membershipId: membership, kind: role, includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const session = randomUUID();
  await runtime.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [session, user, randomUUID().replaceAll("-", ""), f.tenant]);
  const assignment = await asExecutor("SELECT id FROM bm.employee_location_assignments WHERE tenant_id=$1 AND employee_membership_id=$2", [f.tenant, membership]);
  people[name] = { session, membership, assignment };
}
const read = (part: db.TransactionsDayPart, businessDate = day, sessionId = f.sessionId) => db.readTransactionsDay(runtime, { sessionId, locationId: f.location, businessDate, part });
const drop = (category: db.SafeDropCategory, cents: number, occurredAt: string, sessionId = f.sessionId) => db.createSafeDrop(runtime, { sessionId, locationId: f.location,
  occurredAt, category, pncMachineId: null, amount: { currency: "USD", minorUnits: String(cents) }, idempotencyKey: randomUUID() });
const payout = (input: Pick<db.CreatePayoutInput, "method" | "purpose"> & Partial<db.CreatePayoutInput>, cents: number, occurredAt: string, sessionId = f.sessionId) =>
  db.createPayout(runtime, { sessionId, locationId: f.location, occurredAt, amount: { currency: "USD", minorUnits: String(cents) }, idempotencyKey: randomUUID(), ...input });

beforeAll(async () => {
  f = await pncFixture(runtime, inspector, db, { timezone: "America/New_York" });
  const settings = await db.readPncSetup(runtime, { sessionId: f.sessionId, locationId: f.location });
  await db.savePncSetup(runtime, { sessionId: f.sessionId, locationId: f.location, expectedVersion: settings.version, siteName: "DAYREAD1", safeSerial: "UG2", cashiers: [] });
  await person("Emma", "employee"); await person("Manny", "manager");
  today = (await db.readPncMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: new Date().toISOString().slice(0, 7) })).today;
  day = shift(today, -3);
});

describe("one business day of transactions", () => {
  it("answers a day with nothing recorded without storing anything", async () => {
    const before = (await inspector.query("SELECT count(*)::int AS n FROM bm.business_days")).rows[0] as { n: number };
    expect(await read("safe_drops", shift(today, -40))).toEqual({ business_date: shift(today, -40), part: "safe_drops", entries: [], people: [], pnc_cutoff: "22:00", pnc: null });
    expect((await inspector.query("SELECT count(*)::int AS n FROM bm.business_days")).rows[0]).toEqual(before);
  });

  it("gives every entry, newest first, with names, vendor, PNC day, cancellation and what may be done", async () => {
    for (let i = 0; i < 55; i++) await drop("Liquid Cash", 100 + i, await at(day, `06:${String(i).padStart(2, "0")}`));
    const late = await drop("PNC Safe", 31_000, await at(day, "22:25"));
    const typed = await drop("Reg Safe", 5_800, await at(day, "12:00"));
    await db.cancelSafeDrop(runtime, { sessionId: who("Manny").session, locationId: f.location, recordId: typed.id, expectedVersion: 1, cancellationReason: "typed twice", idempotencyKey: randomUUID() });
    const drops = await read("safe_drops");
    expect(drops.entries).toHaveLength(57);
    expect(drops.entries[0]).toMatchObject({ id: late.id, kind: "safe_drop", category: "PNC Safe", amount: { currency: "USD", minor_units: "31000" }, pnc_day: shift(day, 1),
      author: "Synthetic BM-018 owner", mine: true, evidence_ids: [], can_correct: true, can_cancel: true, cancelled: null });
    const times = drops.entries.map((e) => e.occurred_at ?? "");
    expect(times).toEqual([...times].sort().reverse());
    expect(drops.entries.find((e) => e.id === typed.id)).toMatchObject({ status: "cancelled", can_correct: false, can_cancel: false, pnc_day: null,
      cancelled: { by: "Manny", reason: "typed twice" } });
    expect(drops.people.map((p) => p.name).sort()).toEqual(["Manny", "Synthetic BM-018 owner"]);

    await payout({ method: "Check", purpose: "Vendor", vendor: { kind: "other", otherName: "Harbor Beverage" }, invoiceNumber: "HB2207", checkNumber: "1043" }, 41_275, await at(day, "13:30"));
    await payout({ method: "Cash", purpose: "Owner Expense", notes: "Light bulbs" }, 6_000, await at(day, "17:45"), who("Manny").session);
    const paid = await read("payouts");
    expect(paid.entries.map((e) => [e.purpose, e.payee, e.method, e.check_number, e.invoice_number, e.notes, e.author])).toEqual([
      ["Owner Expense", null, "Cash", null, null, "Light bulbs", "Manny"], ["Vendor", "Harbor Beverage", "Check", "1043", "HB2207", "", "Synthetic BM-018 owner"]]);
  });

  it("names the employee and shows the amount only to people who may see pay", async () => {
    const made = await payout({ method: "Cash", purpose: "Payroll", paySubjectId: who("Emma").assignment }, 30_000, new Date().toISOString());
    const payDay = made.businessDate;
    expect((await read("payouts", payDay)).entries).toEqual([expect.objectContaining({ id: made.id, payee: "Emma", projection: "authorized", amount: { currency: "USD", minor_units: "30000" }, pay_period: null })]);
    const asEmployee = await read("payouts", payDay, who("Emma").session);
    expect(asEmployee.people).toEqual([]);
    expect(asEmployee.entries).toEqual([{ id: made.id, kind: "payout", version: 1, status: "active", projection: "restricted", occurred_at: null, created_at: null, category: null, category_name: null, purpose: "Payroll",
      method: null, amount: null, notes: null, invoice_number: null, check_number: null, payee: null, pay_period: null, author_id: null, author: null, mine: false, for_person: null, evidence_ids: null, pnc_day: null,
      cancelled: null, can_correct: false, can_cancel: false }]);
  });

  it("lets an employee change only their own entries", async () => {
    const own = await drop("Liquid Cash", 8_500, await at(day, "11:15"), who("Emma").session);
    const seen = (await read("safe_drops", day, who("Emma").session)).entries;
    expect(seen.filter((e) => e.mine).map((e) => [e.id, e.can_correct, e.can_cancel])).toEqual([[own.id, true, true]]);
    expect(seen.some((e) => !e.mine && (e.can_correct || e.can_cancel))).toBe(false);
    expect((await read("safe_drops")).entries.find((e) => e.id === own.id)).toMatchObject({ mine: false, author: "Emma", can_correct: true });
  });

  it("shows the PNC day to managers with the same numbers as the PNC page, and to nobody else", async () => {
    const pnc = (await read("pnc", shift(day, 1), who("Manny").session)).pnc;
    expect(pnc).toMatchObject({ date: shift(day, 1), cutoff: "22:00", setup: true, owner: false, receipt_cents: null, drops_cents: 31_000, difference_cents: null, reading: false, waiting_receipt_id: null, status: "no_receipt", can_write: true });
    const month = await db.readPncMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: shift(day, 1).slice(0, 7) });
    expect(month.days.find((d) => d.date === shift(day, 1))).toMatchObject({ drops_cents: 31_000, status: "no_receipt" });
    expect((await read("pnc", today)).pnc?.status).toBe("open");
    expect((await read("pnc", day, who("Emma").session)).pnc).toBeNull();
    expect((await read("pnc", shift(today, 1))).pnc).toBeNull();
  });

  it("refuses another location and an unknown part", async () => {
    await expect(db.readTransactionsDay(runtime, { sessionId: f.sessionId, locationId: randomUUID(), businessDate: day, part: "payouts" })).rejects.toMatchObject({ code: "42501" });
    await expect(read("ebt" as db.TransactionsDayPart)).rejects.toMatchObject({ code: "BM422" });
  });
});
