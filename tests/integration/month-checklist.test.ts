import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addTenantMembership, assignLocation, createDatabasePool, processOneMonthCopy, provisionIdentity, readMonthChecklist, readMonthsOverview, reopenMonth, startMonthClosing } from "@bm/database";
import { createPosMigrationTenant } from "../support/pos-migration-fixture.js";

// FX-11 (migration 242): before an open month closes, what is still missing at each location, by the same rule the
// close applies (POS days not sent / not checked; fuel deliveries without cost). Missing stays missing.
if (existsSync(".env")) process.loadEnvFile(".env");
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? ""), worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), worker.end()]); });

let t: Awaited<ReturnType<typeof createPosMigrationTenant>>, other: Awaited<ReturnType<typeof createPosMigrationTenant>>;
let missingLoc = "", completeLoc = "", unusedLoc = "", lastMonth = "", thisMonth = "", membership = "", employeeSid = "";
const days = (month: string) => { const out: string[] = []; const d = new Date(`${month}T12:00:00Z`); const m = d.getUTCMonth();
  while (d.getUTCMonth() === m) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); } return out; };
async function doc(location: string, date: string, review: "open" | "saved") {
  await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
    VALUES ($1,$2,'day',$3,$4,$5,'read',$6,$7)`, [t.tenantId, location, date, t.owner.userId, membership,
    JSON.stringify({ total_sales: 1500, fuel_sales: 1000, merch_sales: 400, taxes: 100, discounts: 0, payment_out: 0, grades: [] }), review]);
}
async function asExecutor(sql: string, values: unknown[]) {
  const c = await inspect.connect();
  try { await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor"); await c.query(sql, values); await c.query("COMMIT"); }
  catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}

beforeAll(async () => {
  t = await createPosMigrationTenant(pool, `Checklist ${randomUUID().slice(0, 6)}`);
  other = await createPosMigrationTenant(pool, `Checklist other ${randomUUID().slice(0, 6)}`);
  [missingLoc = "", completeLoc = "", unusedLoc = ""] = t.locations;
  // The store's month (New York), which the server uses: in UTC the next month starts five hours earlier.
  const now = new Date(`${new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" })}T12:00:00Z`); now.setUTCDate(1);
  thisMonth = now.toISOString().slice(0, 10); now.setUTCMonth(now.getUTCMonth() - 1); lastMonth = now.toISOString().slice(0, 10);
  membership = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [t.tenantId, t.owner.userId])).rows[0]?.id ?? "";
  const lastDays = days(lastMonth);
  // Location A: day 1 checked, day 2 sent but not checked, the rest never sent.
  await doc(missingLoc, lastDays[0] ?? "", "saved"); await doc(missingLoc, lastDays[1] ?? "", "open");
  // Location B: every day checked. Location C (restaurant) never sends POS reports.
  for (const day of lastDays) await doc(completeLoc, day, "saved");
  const user = await provisionIdentity(pool, { email: `checklist-emp-${randomUUID()}@example.invalid`, name: "Checklist employee", emailVerified: true });
  const employeeMembership = await addTenantMembership(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: t.tenantId, actorUserId: t.owner.userId, membershipId: employeeMembership, locationId: missingLoc, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  employeeSid = randomUUID();
  await inspect.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [employeeSid, user, randomUUID().replaceAll("-", ""), t.tenantId]);
});

describe("open-month pre-close checklist", () => {
  it("lists what is missing per location, by date, with missing kept apart from checked and from not in use", async () => {
    const list = await readMonthChecklist(pool, t.owner.sessionId, lastMonth);
    expect(list.month).toBe(lastMonth);
    const byId = new Map(list.locations.map((item) => [item.location_id, item]));
    const lastDays = days(lastMonth);
    expect(byId.get(missingLoc)?.pos).toEqual({ in_use: true, not_sent: lastDays.slice(2), waiting: [lastDays[1]], later: 0 });
    expect(byId.get(completeLoc)?.pos).toEqual({ in_use: true, not_sent: [], waiting: [], later: 0 });
    // Never sent a POS report: not in use, so nothing counts as missing (the close rule agrees).
    expect(byId.get(unusedLoc)?.pos).toMatchObject({ in_use: false, not_sent: [], waiting: [] });
    expect(byId.get(missingLoc)?.fuel.no_cost).toEqual([]);
    expect(byId.get(missingLoc)?.reopened).toBe(false);
    // The same rule the close applies: what this lists is exactly what would be flagged when the month closes.
    const gaps = await inspect.query<{ gaps: { pos_days?: string[] } }>("SELECT bm.month_copy_missing($1,$2,$3::date) AS gaps", [t.tenantId, missingLoc, lastMonth]);
    expect([...(gaps.rows[0]?.gaps.pos_days ?? [])].sort()).toEqual([...lastDays.slice(1)].sort());
  });

  it("this month shows days not due yet as later, not as missing", async () => {
    const list = await readMonthChecklist(pool, t.owner.sessionId, thisMonth);
    const place = list.locations.find((item) => item.location_id === missingLoc);
    // Days after today are later; on the month's last day there are none.
    const tomorrow = new Date(Date.parse(`${new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" })}T12:00:00Z`) + 86_400_000).toISOString();
    if (tomorrow.slice(0, 7) === thisMonth.slice(0, 7)) expect(place?.pos.later).toBeGreaterThan(0); else expect(place?.pos.later).toBe(0);
    expect(place?.pos.not_sent.every((date) => date < new Date().toISOString().slice(0, 10))).toBe(true);
  });

  it("a closed month lists nothing for its locations until it is reopened", { timeout: 180_000 }, async () => {
    await startMonthClosing(pool, t.owner.sessionId);
    // As if closing had started three months ago: last month has closed.
    const start = new Date(`${lastMonth}T12:00:00Z`); start.setUTCMonth(start.getUTCMonth() - 2);
    await asExecutor("UPDATE bm.month_close_settings SET starts_with = $1::date, started_at = '2020-01-01' WHERE tenant_id = $2", [start.toISOString().slice(0, 10), t.tenantId]);
    await asExecutor("UPDATE bm.month_copy_start SET starts_at = '2020-01-01'", []);
    const overview = await readMonthsOverview(pool, t.owner.sessionId);
    const closed = overview.months.find((month) => month.month === lastMonth)?.cells.every((cell) => cell.closed) ?? false;
    if (!closed) return; // Only before the close time of last month (the first 36 h of this month): nothing to assert yet.
    expect((await readMonthChecklist(pool, t.owner.sessionId, lastMonth)).locations).toEqual([]);
    // Reopening waits for the closed copy, which the worker saves.
    for (let i = 0; i < 400; i += 1) { if ((await processOneMonthCopy(worker)).status === "idle") break; }
    await reopenMonth(pool, { sessionId: t.owner.sessionId, locationId: missingLoc, month: lastMonth, reason: "Add the missing reports", managersMayFix: false });
    const reopened = await readMonthChecklist(pool, t.owner.sessionId, lastMonth);
    expect(reopened.locations.map((item) => [item.location_id, item.reopened])).toEqual([[missingLoc, true]]);
    expect(reopened.locations[0]?.pos.not_sent.length).toBeGreaterThan(0);
  });

  it("is for the people who see Months only, and only for their own business", async () => {
    await expect(readMonthChecklist(pool, employeeSid, lastMonth)).rejects.toMatchObject({ code: "BM403" });
    const theirs = await readMonthChecklist(pool, other.owner.sessionId, lastMonth);
    expect(theirs.locations.every((item) => other.locations.includes(item.location_id as never))).toBe(true);
    expect(theirs.locations.some((item) => t.locations.includes(item.location_id as never))).toBe(false);
    await expect(pool.query("SELECT bm.month_preclose_checklist($1::uuid, $2::date)", [employeeSid, lastMonth])).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses a month that has not started", async () => {
    const next = new Date(`${thisMonth}T12:00:00Z`); next.setUTCMonth(next.getUTCMonth() + 1);
    await expect(readMonthChecklist(pool, t.owner.sessionId, next.toISOString().slice(0, 10))).rejects.toMatchObject({ code: "BM422" });
  });
});
