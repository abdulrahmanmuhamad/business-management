import * as db from "@bm/database";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pncFixture } from "../support/pnc-ingestion-fixture.js";
import { keepClosedMonthCopies } from "./month-copy-worker";

// Owner, 19 Dec 2026 (migration 274): money changed to PNC by hand asks which day's PNC report it goes on.
if (existsSync(".env")) process.loadEnvFile(".env");
const runtime = db.createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspector = db.createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
const worker = db.createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => {
  try { while ((await db.processOnePncFoundationJob(worker)).status !== "idle") { /* drain this suite's capture jobs */ } }
  finally { await Promise.all([runtime.end(), inspector.end(), worker.end()]); }
});

type Category = db.SafeDropCategory;
let f: Awaited<ReturnType<typeof pncFixture>>, employee = "", manager = "", today = "";
const refused = (constraint: string) => expect.objectContaining({ constraint });
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

async function asExecutor<T>(action: (client: db.TenantClient) => Promise<T>): Promise<T> {
  const client = await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [f.tenant]);
    await client.query("SET LOCAL ROLE bm_queue_executor");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
/** The instant of a New York wall-clock time. */
const at = async (date: string, time: string) => (await inspector.query<{ at: Date }>("SELECT (($1::date + $2::time) AT TIME ZONE 'America/New_York') AS at", [date, time])).rows[0]?.at.toISOString() ?? "";
async function person(name: string, role: "manager" | "employee") {
  const user = await db.provisionIdentity(runtime, { email: `pnc-choice-${randomUUID()}@example.test`, name, emailVerified: true });
  const membership = await db.addTenantMembership(runtime, { tenantId: f.tenant, actorUserId: f.actor, subjectUserId: user, role, idempotencyKey: randomUUID() });
  await db.assignLocation(runtime, { tenantId: f.tenant, actorUserId: f.actor, membershipId: membership, locationId: f.location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  await db.applyLocationOperationsPreset(runtime, { sessionId: f.sessionId, locationId: f.location, membershipId: membership, kind: role,
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const id = randomUUID();
  await runtime.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [id, user, randomUUID().replaceAll("-", ""), f.tenant]);
  return id;
}
const drop = (category: Category, cents: number, occurredAt: string, sessionId = f.sessionId) => db.createSafeDrop(runtime, { sessionId, locationId: f.location,
  occurredAt, category, pncMachineId: null, amount: { currency: "USD", minorUnits: String(cents) }, idempotencyKey: randomUUID() });
const change = (entry: db.SafeDropProjection, category: Category, pncDay: string | null | undefined, extra: { sessionId?: string; cents?: string; key?: string; version?: number } = {}) =>
  db.correctSafeDrop(runtime, { sessionId: extra.sessionId ?? f.sessionId, locationId: f.location, recordId: entry.id, expectedVersion: extra.version ?? entry.version,
    occurredAt: entry.occurredAt, category, pncMachineId: null, amount: { currency: "USD", minorUnits: extra.cents ?? entry.amount.minorUnits },
    ...(pncDay === undefined ? {} : { pncDay }), idempotencyKey: extra.key ?? randomUUID() });
const day = (date: string) => db.readPncDay(runtime, { sessionId: f.sessionId, locationId: f.location, date });
/** A saved receipt for a day, typed by the owner from a photo that could not be read. */
async function receipt(date: string, cents: number): Promise<db.PncReceipt> {
  const sent = await db.submitPncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, evidenceId: await f.evidence(), evidenceVersion: 1, key: randomUUID() });
  await asExecutor((c) => c.query("UPDATE bm.pnc_receipts SET state='unreadable', problem='unreadable' WHERE tenant_id=$1 AND id=$2", [f.tenant, sent.id]));
  return db.typePncReceipt(runtime, { sessionId: f.sessionId, locationId: f.location, receiptId: sent.id, expectedVersion: sent.version, date, cents });
}

beforeAll(async () => {
  f = await pncFixture(runtime, inspector, db, { timezone: "America/New_York" });
  const settings = await db.readPncSetup(runtime, { sessionId: f.sessionId, locationId: f.location });
  await db.savePncSetup(runtime, { sessionId: f.sessionId, locationId: f.location, expectedVersion: settings.version, siteName: "CHOICE1", safeSerial: "UG1", cashiers: [] });
  employee = await person("Emma", "employee"); manager = await person("Manny", "manager");
  today = (await db.readPncMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: new Date().toISOString().slice(0, 7) })).today;
});

describe("choosing the PNC day", () => {
  it("refuses a change to PNC until a day is chosen, then counts the money on that day only", async () => {
    const dropped = shift(today, -6), chosen = shift(today, -4);
    const entry = await drop("Reg Safe", 50_000, await at(dropped, "16:20"));
    expect(entry).toMatchObject({ pncDay: null, pncDayChosen: false });
    await expect(change(entry, "PNC Safe", null)).rejects.toEqual(refused("pnc_day_required"));
    const { safeDrop } = await change(entry, "PNC Safe", chosen);
    expect(safeDrop).toMatchObject({ category: "PNC Safe", pncDay: chosen, pncDayChosen: true, businessDate: dropped, version: 2 });
    expect((await day(dropped)).drops_cents).toBe(0);
    const counted = await day(chosen);
    expect(counted.drops_cents).toBe(50_000);
    expect(counted.drops).toEqual([expect.objectContaining({ id: entry.id, business_date: dropped, cents: 50_000, change: expect.objectContaining({ was: "Reg Safe", was_pnc_day: null, by: "Synthetic BM-018 owner" }) })]);
    const month = await db.readPncMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: chosen.slice(0, 7) });
    expect(month.closed).toBe(false);
    expect(month.days.find((d) => d.date === chosen)).toMatchObject({ drops_cents: 50_000, drop_count: 1 });

    // Another amount keeps the chosen day; another day moves it; anything but PNC forgets it.
    const amount = await change(entry, "PNC Safe", null, { version: 2, cents: "51000" });
    expect(amount.safeDrop).toMatchObject({ pncDay: chosen, pncDayChosen: true });
    const moved = await change(entry, "PNC Safe", dropped, { version: 3, cents: "51000" });
    expect(moved.safeDrop.pncDay).toBe(dropped);
    expect((await day(chosen)).drops_cents).toBe(0);
    expect((await day(dropped)).drops[0]?.change).toMatchObject({ was: "PNC Safe", was_pnc_day: chosen });
    const back = await change(entry, "Liquid Cash", null, { version: 4, cents: "51000" });
    expect(back.safeDrop).toMatchObject({ pncDay: null, pncDayChosen: false });
    expect((await day(dropped)).drops_cents).toBe(0);
  });

  it("works out the day as before for drops recorded as PNC, and for callers that don't ask", async () => {
    const date = shift(today, -9);
    const late = await drop("PNC Safe", 100, await at(date, "22:25"));
    expect(late).toMatchObject({ pncDay: shift(date, 1), pncDayChosen: false, businessDate: date });
    const old = await drop("Reg Safe", 200, await at(date, "12:00"));
    expect((await change(old, "PNC Safe", undefined)).safeDrop).toMatchObject({ pncDay: date, pncDayChosen: false });
  });

  it("takes weekends and today's open day, not a day ahead or a year ago, and not without PNC", async () => {
    const entry = await drop("Reg Safe", 300, await at(shift(today, -2), "12:00"));
    await expect(change(entry, "PNC Safe", shift(today, 1))).rejects.toEqual(refused("pnc_day_range"));
    await expect(change(entry, "PNC Safe", shift(today, -400))).rejects.toEqual(refused("pnc_day_range"));
    await expect(change(entry, "Reg Safe", today)).rejects.toEqual(refused("pnc_day_range"));
    const weekday = new Date(`${today}T12:00:00Z`).getUTCDay(), saturday = shift(today, -((weekday + 1) % 7) - 7);
    // On a Sunday this Saturday already has a drop from the test above.
    const before = (await day(saturday)).drops_cents;
    expect((await change(entry, "PNC Safe", saturday)).safeDrop.pncDay).toBe(saturday);
    expect((await day(saturday)).drops_cents).toBe(before + 300);
    expect((await change(entry, "PNC Safe", today, { version: 2 })).safeDrop.pncDay).toBe(today);
  });

  it("lets an employee change their own entry, answers a retry once and refuses the same key with another day", async () => {
    const mine = await drop("Liquid Cash", 700, new Date(Date.now() - 60_000).toISOString(), employee), key = randomUUID(), chosen = shift(today, -1);
    await expect(change(mine, "PNC Safe", null, { sessionId: employee })).rejects.toEqual(refused("pnc_day_required"));
    const first = await change(mine, "PNC Safe", chosen, { sessionId: employee, key });
    expect(await change(mine, "PNC Safe", chosen, { sessionId: employee, key })).toEqual(first);
    await expect(change(mine, "PNC Safe", today, { sessionId: employee, key })).rejects.toMatchObject({ code: "23505" });
    const owners = await drop("Liquid Cash", 800, new Date(Date.now() - 60_000).toISOString());
    await expect(change(owners, "PNC Safe", chosen, { sessionId: employee })).rejects.toMatchObject({ code: "42501" });
    expect((await change(owners, "PNC Safe", chosen, { sessionId: manager })).safeDrop.pncDay).toBe(chosen);
  });

  it("keeps the chosen day on a cancelled entry but stops counting it", async () => {
    const chosen = shift(today, -12), entry = await drop("Reg Safe", 900, await at(shift(today, -11), "12:00"));
    await change(entry, "PNC Safe", chosen);
    expect((await day(chosen)).drops_cents).toBe(900);
    const cancelled = await db.cancelSafeDrop(runtime, { sessionId: f.sessionId, locationId: f.location, recordId: entry.id, expectedVersion: 2, cancellationReason: "Typed twice", idempotencyKey: randomUUID() });
    expect(cancelled.safeDrop).toMatchObject({ status: "cancelled", pncDay: chosen, pncDayChosen: true });
    expect((await day(chosen)).drops_cents).toBe(0);
  });
});

describe("fixing a PNC difference", () => {
  it("names the entry with the missing amount, and the day matches once it is changed to PNC", async () => {
    const date = shift(today, -15);
    await drop("PNC Safe", 214_000, await at(date, "14:05"));
    const weekend = await drop("Reg Safe", 50_000, await at(date, "16:20"));
    await drop("Reg Safe", 49_999, await at(date, "16:30"));
    await receipt(date, 264_000);
    const before = await day(date);
    expect(before).toMatchObject({ difference_cents: 50_000, likely: [{ id: weekend.id, why: "other_type", category: "Reg Safe", cents: 50_000, business_date: date, pnc_day: null }] });
    await db.savePncReason(runtime, { sessionId: f.sessionId, locationId: f.location, date, reason: "Not found yet", expectedVersion: 0, expectedDifferenceCents: 50_000, expectedComparison: before.comparison });
    await change(weekend, "PNC Safe", date);
    const after = await day(date);
    expect(after).toMatchObject({ difference_cents: 0, likely: [], reason: { earlier: true } });
    expect(after.comparison).not.toBe(before.comparison);
    const cash = await db.readPncMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: date.slice(0, 7) });
    expect(cash.days.find((d) => d.date === date)?.status).toBe("matched");
  });

  it("looks at the days around it, and at drops typed twice when the receipt is lower", async () => {
    const date = shift(today, -20);
    const next = await drop("PNC Safe", 1_234, await at(date, "22:30"));
    await receipt(date, 1_234);
    expect((await day(date)).likely).toEqual([expect.objectContaining({ id: next.id, why: "other_day", pnc_day: shift(date, 1) })]);
    const low = shift(today, -25);
    const a = await drop("PNC Safe", 22_000, await at(low, "14:02")), b = await drop("PNC Safe", 22_000, await at(low, "14:05"));
    await receipt(low, 22_000);
    expect((await day(low)).likely.map((item) => [item.id, item.why])).toEqual([[b.id, "twice"], [a.id, "twice"]]);
  });

  it("corrects the total of a receipt that was read wrong, by a manager, and lists the earlier total", async () => {
    const date = shift(today, -30);
    await drop("PNC Safe", 6_000, await at(date, "12:00"));
    const saved = await receipt(date, 8_000);
    const fix = (cents: number, sessionId = manager, expectedVersion = saved.version) => db.correctPncReceiptTotal(runtime, { sessionId, locationId: f.location, receiptId: saved.id, expectedVersion, cents });
    await expect(fix(6_000, employee)).rejects.toMatchObject({ code: "BM404" });
    await expect(fix(8_000)).rejects.toEqual(refused("pnc_receipt_same_total"));
    await expect(fix(6_000, manager, 99)).rejects.toEqual(refused("pnc_receipt_version"));
    expect(await fix(6_000)).toMatchObject({ state: "saved", total_cents: 6_000, typed_by: "Manny", version: saved.version + 1 });
    expect(await day(date)).toMatchObject({ difference_cents: 0, total_changes: [{ before_cents: 8_000, total_cents: 6_000, by: "Manny" }] });
  });
});

describe("money that already moved, and closed months", () => {
  it("refuses money that already joined PNC or was picked up", async () => {
    await db.saveCashStart(runtime, { sessionId: f.sessionId, locationId: f.location, startDate: shift(today, -3), ones: 0, weekend: 0, expectedVersion: 0, reason: null });
    const now = () => new Date(Date.now() - 30_000).toISOString();
    const early = await drop("Reg Safe", 42_000, now());
    await db.convertCashWeekend(runtime, { sessionId: f.sessionId, locationId: f.location, requestId: randomUUID(), note: null });
    await drop("Reg Safe", 50_000, now());
    // The balance would cover it, but this entry's money left with the conversion.
    await expect(change(early, "PNC Safe", today)).rejects.toEqual(refused("safe_drop_already_pnc"));
    const late = await drop("Reg Safe", 1_000, now());
    expect((await change(late, "PNC Safe", today)).safeDrop.pncDay).toBe(today);
    const ones = await drop("Liquid Cash", 5_000, now());
    await db.recordCashPickup(runtime, { sessionId: f.sessionId, locationId: f.location, requestId: randomUUID(), kind: "ones", cents: 2_000, full: false, at: null, note: null, photo: null });
    await expect(change(ones, "PNC Safe", today)).rejects.toEqual(refused("safe_drop_money_moved"));
  });

  it("refuses a PNC day in a closed month, and logs the change once the owner reopens it", async () => {
    const monthStart = `${today.slice(0, 7)}-01`, closedDay = shift(monthStart, -20), entry = await drop("Reg Safe", 1_500, await at(shift(today, -8) < monthStart ? today : shift(today, -8), "00:01"));
    await asExecutor((c) => c.query(`INSERT INTO bm.month_close_settings (tenant_id, starts_with) VALUES ($1, $2::date - interval '6 months')
      ON CONFLICT (tenant_id) DO UPDATE SET starts_with = EXCLUDED.starts_with`, [f.tenant, monthStart]).catch(() => undefined));
    const closed = (await inspector.query<{ closed: boolean }>("SELECT bm.month_is_closed($1,$2,$3::date) AS closed", [f.tenant, f.location, closedDay])).rows[0]?.closed;
    if (closed !== true) return; // The first day and a half of a month: last month is still open.
    await expect(change(entry, "PNC Safe", closedDay)).rejects.toMatchObject({ code: "BM423", constraint: "month_closed" });
    await keepClosedMonthCopies(worker);
    await db.reopenMonth(runtime, { sessionId: f.sessionId, locationId: f.location, month: closedDay.slice(0, 7) + "-01", reason: "PNC fix", managersMayFix: false });
    await expect(change(entry, "PNC Safe", closedDay, { sessionId: manager })).rejects.toMatchObject({ constraint: "month_closed" });
    expect((await change(entry, "PNC Safe", closedDay)).safeDrop.pncDay).toBe(closedDay);
    const logged = await asExecutor((c) => c.query("SELECT area, record_type FROM bm.closed_month_changes WHERE tenant_id=$1 AND record_id=$2", [f.tenant, entry.id]));
    expect(logged.rows).toEqual([{ area: "cash", record_type: "safe_drop_revisions" }]);
  });
});
