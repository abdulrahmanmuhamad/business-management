import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, createDatabasePool, createOwnTimeLog, createSafeDrop, createScheduleVersion, createTenantFoundation, inviteAccountant,
  noteAccountantDownload, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion, readAccountantCash, readAccountantLottery,
  readAccountantPay, readTeamPay, recordPay, redeemEnrollmentInvitation, setPayRate, setPaySchedule, type AccountantArea
} from "@bm/database";
import { clockedWhole } from "../support/own-clock.js";

// Owner, 20 Nov 2026: the accountant's Employee pay, Cash & bank and Lottery & EBT pages (migration 171).
if (existsSync(".env")) process.loadEnvFile(".env");
process.env.BETTER_AUTH_SECRET ??= "synthetic-test-secret-synthetic-test-secret";
const pool = createDatabasePool(process.env.TEST_DATABASE_URL ?? "");
const inspect = createDatabasePool(process.env.TEST_MIGRATION_DATABASE_URL ?? "");
afterAll(async () => { await Promise.all([pool.end(), inspect.end()]); });

const tenant = randomUUID(), llcA = randomUUID(), llcB = randomUUID(), liberty = randomUUID(), dolfield = randomUUID();
const minute = 60_000, hour = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, "Z");
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 24 * hour).toISOString().slice(0, 10);
let owner = "", ownerSession = "", ownerMembership = "", worker = "", day = "", withRates = "", noRates = "", salesOnly = "";
let period = { from: "", through: "" };

async function session(userId: string, selected: string | null): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), selected]);
  return id;
}
async function accountant(areas: AccountantArea[], rates: boolean): Promise<string> {
  const email = `acct-more-${randomUUID()}@example.test`;
  const invited = await inviteAccountant(pool, { sessionId: ownerSession, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [llcA], locations: [], areas, show_pay_rates: rates, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true WHERE email = $1 RETURNING id", [email]);
  const id = await session(user.rows[0]?.id ?? "", null);
  await redeemEnrollmentInvitation(pool, id, invited.secret, randomUUID());
  return id;
}
async function evidence(): Promise<string> {
  const id = randomUUID(), client = await inspect.connect();
  try {
    await client.query("BEGIN"); await client.query("SET LOCAL ROLE bm_queue_executor"); await client.query("SET CONSTRAINTS ALL DEFERRED");
    await client.query(`INSERT INTO bm.evidence_objects (tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
      VALUES ($1,$2,$3,'entry_attachment','manual_upload','operational','clean',1,$4)`, [tenant, id, liberty, owner]);
    await client.query(`INSERT INTO bm.evidence_object_versions (tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
      VALUES ($1,$2,1,'slip.jpg','image/jpeg',32,$3,'local_private',$4,$5)`, [tenant, id, "c".repeat(64), `tenants/${tenant}/evidence/${id}/versions/1/original`, owner]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  return id;
}
async function refused(work: Promise<unknown>): Promise<string | undefined> {
  try { await work; } catch (caught) { return (caught as { code?: string }).code; }
  return undefined;
}
const move = (m: { kind: string; fromLoc: string | null; fromType: string; toLoc: string | null; toType: string | null; cents: number; on: string; pnc?: string; note?: string }) =>
  inspect.query(`INSERT INTO bm.cash_movements (tenant_id,id,kind,from_location,from_type,to_location,to_type,cents,occurred_at,occurred_on,pnc_date,note,from_before,to_before,created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,($10::date + time '12:00') AT TIME ZONE 'UTC',$10,$9,$11,100000,0,$12)`,
    [tenant, randomUUID(), m.kind, m.fromLoc, m.fromType, m.toLoc, m.toType, m.cents, m.pnc ?? null, m.on, m.note ?? null, owner]);

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: llcA, locationId: liberty, tenantName: "Synthetic accountant more", legalEntityName: "LLC A [more]",
    locationName: "Liberty", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  await inspect.query("INSERT INTO bm.legal_entities (tenant_id,id,name) VALUES ($1,$2,'LLC B [more]')", [tenant, llcB]);
  await inspect.query(`INSERT INTO bm.locations (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
    VALUES ($1,$2,$3,'Dolfield','gas_station','UTC','USD',2,'22:00','00:00')`, [tenant, dolfield, llcB]);
  owner = await provisionIdentity(pool, { email: `acct-more-owner-${randomUUID()}@example.test`, name: "Olivia Owner", emailVerified: true });
  ownerMembership = await provisionTenantPrimaryOwner(pool, tenant, owner);
  ownerSession = await session(owner, tenant);
  withRates = await accountant(["pay", "cash", "lottery_ebt"], true);
  noRates = await accountant(["pay"], false);
  salesOnly = await accountant(["sales"], false);

  // One employee: an 8-hour shift 30 hours ago at $15.00 an hour, paid $50.00 of it.
  const user = await provisionIdentity(pool, { email: `acct-more-worker-${randomUUID()}@example.test`, name: "Ahmed Saleh", emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: owner, subjectUserId: user, role: "employee", idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [tenant, membership]);
  worker = await assignLocation(pool, { tenantId: tenant, actorUserId: owner, membershipId: membership, locationId: liberty, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  const workerSession = await session(user, tenant);
  const start = Math.floor(Date.now() / minute) * minute - 30 * hour;
  day = iso(start).slice(0, 10);
  period = { from: addDays(day, -5), through: addDays(day, 3) };
  const draft = await createScheduleVersion(pool, { sessionId: ownerSession, locationId: liberty, label: "Synthetic", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: worker, localDate: day, localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + 8 * hour).slice(0, 19),
      resolvedStartAt: iso(start), resolvedEndAt: iso(start + 8 * hour), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false }] });
  const shift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1", [worker])).rows[0]?.id ?? "";
  await clockedWhole(inspect, shift);
  await createOwnTimeLog(pool, { sessionId: workerSession, employeeLocationId: worker, shiftAssignmentId: shift, startsAt: iso(start), endsAt: iso(start + 8 * hour), breaks: [], idempotencyKey: randomUUID() });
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
  await setPayRate(pool, { sessionId: ownerSession, employeeLocationId: worker, hourlyRate: "15", effectiveFrom: "2026-01-01" });
  await setPaySchedule(pool, { sessionId: ownerSession, employeeLocationIds: [worker], frequency: "monthly", payWeekday: null, anchor: null });
  const row = (await readTeamPay(pool, { sessionId: ownerSession, locationId: null, mode: "current", from: day, through: day })).rows.find(r => r.employee_location_id === worker);
  await recordPay(pool, { sessionId: ownerSession, employeeLocationId: worker, from: row?.period_start ?? day, through: row?.period_end ?? day, amountMinor: "5000",
    method: "Cash", checkNumber: null, evidenceIds: [await evidence()], advanceId: null, advanceMinor: null, key: randomUUID() });

  // Cash: weekend money joins PNC, a transfer to Dolfield (not his), money from the owner, a pickup; a till $12.40 short.
  await move({ kind: "convert", fromLoc: liberty, fromType: "weekend", toLoc: liberty, toType: "pnc", cents: 30000, on: day, pnc: day });
  await move({ kind: "transfer", fromLoc: liberty, fromType: "ones", toLoc: dolfield, toType: "weekend", cents: 200000, on: day, note: "Change for the weekend" });
  await move({ kind: "transfer", fromLoc: null, fromType: "owner", toLoc: liberty, toType: "ones", cents: 50000, on: day });
  await move({ kind: "pickup", fromLoc: liberty, fromType: "ones", toLoc: null, toType: null, cents: 10000, on: day });
  await move({ kind: "transfer", fromLoc: dolfield, fromType: "ones", toLoc: dolfield, toType: "weekend", cents: 999, on: day });
  await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,shift_position,shift_label,register_no,submitted_by,submitted_membership,read_state,read_values,review)
    VALUES ($1,$2,'till',$3,1,'Morning',1,$4,$5,'read',$6,'saved')`, [tenant, liberty, day, owner, ownerMembership,
    JSON.stringify({ sales: 0, tax: 0, total_sales: 0, fuel_sales: 0, merch_sales: 0, short_over: -1240 })]);

  for (const [category, cents] of [["PNC Safe", 40000], ["Liquid Cash", 2500]] as const) {
    await createSafeDrop(pool, { sessionId: ownerSession, locationId: liberty, occurredAt: new Date(Date.now() - 60_000).toISOString(), category,
      pncMachineId: null, amount: { currency: "USD", minorUnits: String(cents) }, idempotencyKey: randomUUID() });
  }

  // Lottery: a day with Lotto and paid out typed, and a $5 pack that sold 10 tickets; EBT the same day.
  await inspect.query(`INSERT INTO bm.lottery_days (tenant_id,id,location_id,business_date,lotto_register,lotto_actual,scratch_register,payout_register,payout_actual,created_by,updated_by)
    VALUES ($1,$2,$3,$4,50000,49000,5200,12000,12000,$5,$5)`, [tenant, randomUUID(), liberty, day, owner]);
  const cell = randomUUID(), pack = randomUUID();
  await inspect.query("INSERT INTO bm.lottery_cells (tenant_id,id,location_id,cell_number,added_on,created_by) VALUES ($1,$2,$3,1,$4,$5)", [tenant, cell, liberty, addDays(day, -1), owner]);
  await inspect.query(`INSERT INTO bm.lottery_packs (tenant_id,id,location_id,cell_id,game_name,ticket_cents,opening_number,direction,started_on,created_by,updated_by)
    VALUES ($1,$2,$3,$4,'Lucky 7s',500,50,'down',$5,$6,$6)`, [tenant, pack, liberty, cell, addDays(day, -1), owner]);
  await inspect.query(`INSERT INTO bm.lottery_closings (tenant_id,location_id,pack_id,business_date,closing_number,entered_by,updated_by)
    VALUES ($1,$2,$3,$4,40,$5,$5)`, [tenant, liberty, pack, day, owner]);
  await inspect.query(`INSERT INTO bm.ebt_entries (tenant_id,id,location_id,business_date,position,shift_label,amount_cents,created_by,updated_by)
    VALUES ($1,$2,$3,$4,1,'Morning',2500,$5,$5)`, [tenant, randomUUID(), liberty, day, owner]);
});

describe("accountant employee pay", () => {
  it("shows hours, earned and paid per person, and the rate only when allowed", async () => {
    const p = await readAccountantPay(pool, { sessionId: withRates, place: "all", ...period });
    expect(p.locations.map(l => l.name)).toEqual(["Liberty"]);
    expect(p.people).toEqual([expect.objectContaining({ location_id: liberty, name: "Ahmed Saleh", paid_seconds: 8 * 3600, overtime_seconds: 0,
      earned: 12000, paid: 5000, rate_missing: false, rate: "15.0000" })]);
    expect(p.payments).toEqual([expect.objectContaining({ name: "Ahmed Saleh", method: "Cash", amount: 5000,
      for: [expect.objectContaining({ advance: false, amount: 5000 })] })]);
    const hidden = await readAccountantPay(pool, { sessionId: noRates, place: "all", ...period });
    expect(hidden.show_rates).toBe(false);
    expect(hidden.people[0]?.rate).toBeNull();
    expect(hidden.people[0]?.earned).toBe(12000);
  });

  it("refuses an accountant without Employee pay, and places that are not his", async () => {
    expect(await refused(readAccountantPay(pool, { sessionId: salesOnly, place: "all", ...period }))).toBe("BM403");
    expect(await refused(readAccountantPay(pool, { sessionId: withRates, place: `loc:${dolfield}`, ...period }))).toBe("BM404");
    expect(await refused(readAccountantCash(pool, { sessionId: noRates, place: "all", ...period }))).toBe("BM403");
    expect(await refused(readAccountantLottery(pool, { sessionId: noRates, place: "all", ...period }))).toBe("BM403");
  });
});

describe("accountant cash and bank", () => {
  it("lists money moved, hiding a location he may not see", async () => {
    const c = await readAccountantCash(pool, { sessionId: withRates, place: "all", ...period });
    expect(c.movements.map(m => [m.kind, m.from.text, m.to.text, m.side, m.cents])).toEqual(expect.arrayContaining([
      ["convert", "Liberty · Weekend Safe Drop", "Liberty · PNC", "inside", 30000],
      ["transfer", "Liberty · 1's and 5's", "Another location", "out", 200000],
      ["transfer", "Owner", "Liberty · 1's and 5's", "in", 50000],
      ["pickup", "Liberty · 1's and 5's", "Picked up", "out", 10000]]));
    // A move only between Dolfield's own kinds is not his.
    expect(c.movements).toHaveLength(4);
    expect(JSON.stringify(c)).not.toContain("Dolfield");
    expect(c.movements.find(m => m.to.text === "Another location")).toMatchObject({ note: "Change for the weekend", by: "Owner", to: { location_id: null } });
  });

  it("adds up safe drops by kind, compares PNC safe money with the deposit, and lists short tills", async () => {
    const c = await readAccountantCash(pool, { sessionId: withRates, place: `loc:${liberty}`, ...period });
    // The PNC day ends at 10 PM: a drop after that belongs to tomorrow, which is not over yet.
    const dropped = new Date(Date.now() - 2 * 60_000), late = dropped.getUTCHours() >= 22;
    expect(c.pnc_days).toEqual([expect.objectContaining({ location_id: liberty, date: day, drops: 30000, deposit: null, difference: null, open: false }),
      ...(late ? [] : [expect.objectContaining({ date: dropped.toISOString().slice(0, 10), drops: 40000, open: true })])]);
    expect(c.tills).toEqual([expect.objectContaining({ date: day, shift: "Morning", register: 1, short_over: -1240 })]);
    expect(c.short_over[liberty]).toBe(-1240);
    expect(c.drops).toEqual([{ location_id: liberty, kind: "PNC safe (to the bank)", cents: 40000, count: 1 },
      { location_id: liberty, kind: "1's and 5's", cents: 2500, count: 1 }]);
  });
});

describe("accountant lottery and EBT", () => {
  it("shows each lottery day, scratch-offs per game and EBT", async () => {
    const l = await readAccountantLottery(pool, { sessionId: withRates, place: "all", ...period });
    const byDate = new Map(l.days.map(d => [d.date, d]));
    expect(byDate.get(day)).toMatchObject({ entered: true, lotto_register: 50000, lotto_actual: 49000, scratch_register: 5200, scratch_actual: 5000,
      scratch_missing: 0, payout_register: 12000, payout_actual: 12000, ebt: 2500 });
    // The day before: the pack was out but no closing was typed.
    expect(byDate.get(addDays(day, -1))).toMatchObject({ entered: false, scratch_actual: 0, scratch_missing: 1, ebt: 0 });
    expect(l.games).toEqual([{ location_id: liberty, game: "Lucky 7s", ticket: 500, tickets: 10, cents: 5000 }]);
  });

  it("notes the new downloads and refuses them without the area", async () => {
    await noteAccountantDownload(pool, { sessionId: withRates, place: "all", ...period, file: "lottery", label: "Lottery & EBT" });
    await noteAccountantDownload(pool, { sessionId: withRates, place: "all", ...period, file: "cash", label: "Cash & bank" });
    expect(await refused(noteAccountantDownload(pool, { sessionId: noRates, place: "all", ...period, file: "cash", label: "Cash" }))).toBe("BM403");
    const rows = await inspect.query<{ file: string }>("SELECT file FROM bm.accountant_downloads WHERE tenant_id=$1 ORDER BY downloaded_at", [tenant]);
    expect(rows.rows.map(r => r.file)).toEqual(["lottery", "cash"]);
  });
});
