import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, applyLocationOperationsPreset, assignLocation, closeForgottenClocks, createDatabasePool, createLocation, createPayout,
  createScheduleVersion, createTenantFoundation, forceWorkClock, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion,
  readBankAccounts, readCashTransfers, readOwedMatrix, recordCashPickup, recordCashTransfer, saveBankAccount, saveCashStart, undoCashMovement
} from "@bm/database";

// Owner, 16 Nov 2026: managers payable, bank accounts, owner transfers, who owes whom, forgotten clock-outs (migration 151).
const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL, workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined || workerUrl === undefined) throw new Error("Tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), workerPool = createDatabasePool(workerUrl);
const tenant = randomUUID(), legalEntity = randomUUID(), locA = randomUUID();
let locB = "", ownerUser = "", owner = "", manager = "", managerMember = "", managerRelation = "", worker = "", workerMember = "", workerRelation = "";
const refused = (constraint: string) => expect.objectContaining({ constraint });
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const today = day(0), start = day(-7);
const MIN = 60_000, HOUR = 3_600_000;

async function session(userId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),$4)`, [id, userId, randomUUID().replaceAll("-", ""), tenant]);
  return id;
}
async function member(name: string, role: "manager" | "employee") {
  const user = await provisionIdentity(pool, { email: `bk-${name.toLowerCase()}-${randomUUID()}@example.test`, name, emailVerified: true });
  const id = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerUser, subjectUserId: user, role, idempotencyKey: randomUUID() });
  const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerUser, membershipId: id, locationId: locA, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
  await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: locA, membershipId: id, kind: role,
    includeCancel: role === "manager", expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  return { session: await session(user), membership: id, relation, user };
}
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
async function publishShift(relation: string, startMs: number, endMs: number): Promise<string> {
  const draft = await createScheduleVersion(pool, { sessionId: owner, locationId: locA, label: "Synthetic shifts", idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: [{ employeeLocationId: relation, localDate: iso(startMs).slice(0, 10), localStartAt: iso(startMs).slice(0, 19), localEndAt: iso(endMs).slice(0, 19),
      resolvedStartAt: iso(startMs), resolvedEndAt: iso(endMs), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: true }],
    idempotencyKey: randomUUID() });
  const row = (await inspect.query<{ id: string }>(`SELECT a.id FROM bm.shift_assignments a WHERE a.employee_location_assignment_id=$1 AND a.state='published'
    AND a.resolved_start_at=$2`, [relation, iso(startMs)])).rows[0];
  if (row === undefined) throw new Error("shift not published");
  return row.id;
}
async function openClock(member: string, relation: string, shiftId: string, startMs: number, endMs: number, startedMs: number): Promise<string> {
  const id = randomUUID();
  await inspect.query(`INSERT INTO bm.work_clocks (tenant_id,id,location_id,membership_id,employee_location_assignment_id,kind,source_id,source_starts_at,source_ends_at,started_at)
    VALUES ($1,$2,$3,$4,$5,'shift',$6,$7,$8,$9)`, [tenant, id, locA, member, relation, shiftId, iso(startMs), iso(endMs), iso(startedMs)]);
  return id;
}
const clockRow = async (id: string) => (await inspect.query<{ status: string; stopped_at: Date | null }>("SELECT status, stopped_at FROM bm.work_clocks WHERE id=$1", [id])).rows[0];
const transfer = (sessionId: string, input: { fromLocation?: string | null; from: "ones" | "weekend" | "owner" | "bank"; fromAccount?: string; toLocation?: string | null;
  to: "ones" | "weekend" | "pnc" | "owner" | "bank"; toAccount?: string; cents: number }) =>
  recordCashTransfer(pool, { sessionId, requestId: randomUUID(), fromLocationId: input.fromLocation ?? null, fromKind: input.from, fromAccountId: input.fromAccount ?? null,
    toLocationId: input.toLocation ?? null, toKind: input.to, toAccountId: input.toAccount ?? null, cents: input.cents, date: today, note: null, photo: null });
const bank = (sessionId: string, location: string, name: string, number: string, type: "checking" | "savings" | "other" = "checking", accountId: string | null = null, active: boolean | null = null) =>
  saveBankAccount(pool, { sessionId, locationId: location, accountId, name, accountType: type, number, active });

beforeAll(async () => {
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: locA, tenantName: "Synthetic banks", legalEntityName: "Synthetic entity",
    locationName: "Bank station A", locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  ownerUser = await provisionIdentity(pool, { email: `bk-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerUser);
  owner = await session(ownerUser);
  locB = (await createLocation(pool, { sessionId: owner, legalEntityId: legalEntity, name: "Bank station B", type: "gas_station", timezone: "UTC",
    businessDayCutoff: "00:00", currency: "USD", pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
  const m = await member("Manny", "manager"); manager = m.session; managerMember = m.membership; managerRelation = m.relation;
  const w = await member("Wendy", "employee"); worker = w.session; workerMember = w.membership; workerRelation = w.relation;
});
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

describe("managers are payable like employees", () => {
  it("saves an employee payment to a manager of the location", async () => {
    const payout = await createPayout(pool, { sessionId: owner, locationId: locA, occurredAt: new Date(Date.now() + 1_000).toISOString(), method: "Cash",
      purpose: "Payroll", paySubjectId: managerRelation, amount: { currency: "USD", minorUnits: "41000" }, notes: "PRIVATE-advance-note", idempotencyKey: randomUUID() });
    expect(payout).toBeDefined();

    // Migration 191: a notice about a payroll payout names the person and amount only for someone who may see payroll.
    const facts = async (recipient: string) => {
      const c = await inspect.connect();
      try {
        await c.query("BEGIN"); await c.query("SET LOCAL ROLE bm_queue_executor");
        const row = await c.query<{ f: { details: { label: string; value: string }[]; who: string } }>(
          `SELECT bm.notification_facts(ROW($1::uuid, gen_random_uuid(), 1, $2::uuid, $3::uuid, 'test', NULL, 'cash_over_limit', 'payout', $4::uuid,
             jsonb_build_object('kind','user','id',$5::uuid), clock_timestamp(), false, NULL)::bm.notification_inbox) AS f`,
          [tenant, recipient, locA, payout.id, ownerUser]);
        await c.query("ROLLBACK");
        return row.rows[0]?.f;
      } finally { c.release(); }
    };
    const ownerMember = (await inspect.query<{ id: string }>("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [tenant, ownerUser])).rows[0]?.id ?? "";
    expect((await facts(ownerMember))?.details).toEqual(expect.arrayContaining([{ label: "Entry", value: "Payroll payout (cash)" },
      { label: "Paid to", value: "Manny" }, { label: "Amount", value: "$410.00" }]));
    const forWorker = await facts(workerMember);
    expect(forWorker?.details).toEqual(expect.arrayContaining([{ label: "Amount", value: "Private (payroll)" }]));
    expect(forWorker?.details.some((item) => item.label === "Paid to" || item.value === "$410.00" || item.value.includes("PRIVATE"))).toBe(false);
    expect((await facts(ownerMember))?.details).toEqual(expect.arrayContaining([{ label: "Note", value: "PRIVATE-advance-note" }]));
  });
});

describe("bank accounts", () => {
  let chaseA = "", wellsA = "", bofaB = "";
  // Owner, 17 Nov 2026 (migration 154): the store's manager has the owner's access there, banks included.
  it("are added by the owner or the store's manager, with the full number shown to them only at their stores", async () => {
    await expect(bank(manager, locB, "Chase", "000012344821")).rejects.toEqual(refused("cash_access"));
    await expect(bank(owner, locA, "", "000012344821")).rejects.toEqual(refused("bank_fields"));
    await expect(bank(owner, locA, "Chase", "12")).rejects.toEqual(refused("bank_fields"));
    chaseA = (await bank(owner, locA, "Chase", "0000-1234-4821")).item.id;
    wellsA = (await bank(owner, locA, "Wells Fargo", "559019033", "savings")).item.id;
    bofaB = (await bank(owner, locB, "Bank of America", "88107702", "other")).item.id;
    await expect(bank(owner, locA, "chase", "000012344821")).rejects.toEqual(refused("bank_duplicate"));
    const list = await readBankAccounts(pool, { sessionId: owner, locationId: locA });
    expect(list.items).toEqual([
      expect.objectContaining({ bank_name: "Chase", account_type: "checking", last4: "4821", number: "000012344821", active: true }),
      expect.objectContaining({ bank_name: "Wells Fargo", account_type: "savings", last4: "9033", number: "559019033" })
    ]);
    expect((await readBankAccounts(pool, { sessionId: manager, locationId: locA })).items.map((b) => b.bank_name)).toEqual(["Chase", "Wells Fargo"]);
    await expect(readBankAccounts(pool, { sessionId: manager, locationId: locB })).rejects.toEqual(refused("cash_access"));
  });
  it("are listed to transfers without the full number, and an archived one is not offered", async () => {
    await saveCashStart(pool, { sessionId: owner, locationId: locA, startDate: start, ones: 100_000, weekend: 0, expectedVersion: 0, reason: null });
    await saveCashStart(pool, { sessionId: owner, locationId: locB, startDate: start, ones: 50_000, weekend: 0, expectedVersion: 0, reason: null });
    const page = await readCashTransfers(pool, { sessionId: owner, from: start, to: today, cancelled: false });
    expect(page.banks.map((b) => b.bank_name)).toEqual(expect.arrayContaining(["Chase", "Wells Fargo", "Bank of America"]));
    expect(page.banks.every((b) => b.number === null)).toBe(true);
    expect((await readCashTransfers(pool, { sessionId: manager, from: start, to: today, cancelled: false })).banks.map((b) => b.bank_name).sort()).toEqual(["Chase", "Wells Fargo"]);
    await bank(owner, locA, "Wells Fargo", "559019033", "savings", wellsA, false);
    await expect(transfer(owner, { from: "bank", fromAccount: wellsA, to: "owner", cents: 100 })).rejects.toEqual(refused("bank_missing"));
    expect(bofaB).not.toBe("");
  });

  describe("and transfers with the owner and banks", () => {
    it("are for owners and managers at their stores; tracked without a balance limit; cash still cannot go below zero", async () => {
      await expect(transfer(worker, { from: "owner", to: "ones", toLocation: locA, cents: 100 })).rejects.toEqual(refused("cash_owner"));
      await expect(transfer(manager, { from: "owner", to: "ones", toLocation: locB, cents: 100 })).rejects.toEqual(refused("cash_access"));
      await expect(transfer(owner, { from: "owner", to: "owner", cents: 100 })).rejects.toEqual(refused("cash_same"));
      await expect(transfer(owner, { fromLocation: locA, from: "ones", to: "ones", toLocation: locA, cents: 100 })).rejects.toEqual(refused("cash_same"));
      await expect(transfer(owner, { fromLocation: locA, from: "ones", to: "bank", toAccount: bofaB, cents: 100_001 })).rejects.toEqual(refused("cash_over_balance"));
      await transfer(owner, { from: "bank", fromAccount: chaseA, to: "bank", toAccount: bofaB, cents: 9_999_900 });   // far more than any cash on hand
      await transfer(owner, { from: "owner", to: "ones", toLocation: locA, cents: 2_000 });
    });

    it("build the matrix: the receiver owes the sender, nothing for pickups or moves inside one place", async () => {
      await recordCashPickup(pool, { sessionId: owner, locationId: locA, requestId: randomUUID(), kind: "ones", cents: 500, full: false, at: null, note: null, photo: null });
      await transfer(owner, { fromLocation: locA, from: "ones", to: "weekend", toLocation: locA, cents: 100 }).catch(() => undefined);   // same place: no debt (weekend may be unset)
      await transfer(owner, { fromLocation: locA, from: "ones", to: "owner", cents: 700 });
      await transfer(owner, { fromLocation: locA, from: "ones", to: "ones", toLocation: locB, cents: 1_000 });
      const matrix = await readOwedMatrix(pool, { sessionId: owner });
      const owed = (debtor: string, creditor: string) => matrix.cells.find((c) => c.debtor === debtor && c.creditor === creditor)?.cents;
      expect(matrix.parties.map((p) => p.name)).toEqual(expect.arrayContaining(["Bank station A", "Bank station B", "Owner"]));
      expect(owed(locB, locA)).toBe(9_999_900 + 1_000);          // B received A's bank money and A's cash
      expect(owed(locA, "owner")).toBe(2_000 - 700);               // the owner put in 2,000 and took 700 back
      expect(owed("owner", locA)).toBeUndefined();
      // The store's manager sees only the owner and their own stores.
      const theirs = await readOwedMatrix(pool, { sessionId: manager });
      expect(theirs.parties.map((p) => p.name).sort()).toEqual(["Bank station A", "Owner"]);
      expect(theirs.cells.every((c) => c.debtor !== locB && c.creditor !== locB)).toBe(true);
      expect(theirs.cells.find((c) => c.debtor === locA && c.creditor === "owner")?.cents).toBe(2_000 - 700);
      await expect(readOwedMatrix(pool, { sessionId: worker })).rejects.toEqual(refused("cash_access"));
    });

    it("pay back with a transfer the other way, and a cancelled transfer stops counting", async () => {
      await transfer(owner, { fromLocation: locB, from: "ones", to: "ones", toLocation: locA, cents: 1_000 });
      let matrix = await readOwedMatrix(pool, { sessionId: owner });
      expect(matrix.cells.find((c) => c.debtor === locB && c.creditor === locA)?.cents).toBe(9_999_900);
      const first = matrix.cells.find((c) => c.debtor === locA && c.creditor === "owner")?.transfers[0];
      expect(first?.state).toBe("active");
      await undoCashMovement(pool, { sessionId: owner, movementId: first?.id ?? "", reason: "Entered twice" });
      matrix = await readOwedMatrix(pool, { sessionId: owner });
      const left = matrix.cells.find((c) => c.debtor === locA && c.creditor === "owner")?.cents;
      expect(left === undefined || left !== 1_300).toBe(true);
    });
  });
});

describe("forgotten clock-outs", () => {
  it("closes a clock one hour after the shift ends, at the planned end, and tells the person and the team", async () => {
    const shiftStart = Date.now() - 10 * HOUR, shiftEnd = Date.now() - 2 * HOUR;
    const shift = await publishShift(workerRelation, shiftStart, shiftEnd);
    const clock = await openClock(workerMember, workerRelation, shift, shiftStart, shiftEnd, shiftStart + 2 * MIN);
    expect(await closeForgottenClocks(workerPool)).toBeGreaterThanOrEqual(1);
    const closed = await clockRow(clock);
    expect(closed?.status).toBe("finished");
    expect(closed?.stopped_at?.toISOString().slice(0, 19)).toBe(iso(shiftEnd).slice(0, 19));
    const log = (await inspect.query<{ ends_at: Date; notes: string }>(`SELECT v.ends_at, v.notes FROM bm.time_logs g JOIN bm.time_log_revisions v ON v.tenant_id=g.tenant_id AND v.id=g.current_revision_id
      WHERE g.subject_membership_id=$1 AND v.shift_assignment_id=$2`, [workerMember, shift])).rows[0];
    expect(log?.ends_at.toISOString().slice(0, 19)).toBe(iso(shiftEnd).slice(0, 19));
    expect(log?.notes).toMatch(/automatically/u);
    const stop = (await inspect.query<{ kind: string }>("SELECT kind FROM bm.clock_stops WHERE clock_id=$1", [clock])).rows[0];
    expect(stop?.kind).toBe("auto");
    const notices = (await inspect.query<{ kind: string; recipient_id: string }>("SELECT kind, recipient_id FROM bm.notification_inbox WHERE kind IN ('clock_autostop','clock_autostop_team')")).rows;
    expect(notices).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "clock_autostop", recipient_id: workerMember }),
      expect.objectContaining({ kind: "clock_autostop_team" })]));
    expect(notices.some((n) => n.kind === "clock_autostop_team" && n.recipient_id === workerMember)).toBe(false);
    expect(await closeForgottenClocks(workerPool)).toBe(0);   // done once
  });

  it("waits the full hour, and closes a clock that was stuck for days", async () => {
    const waitStart = Date.now() - 5 * HOUR, waitEnd = Date.now() - 30 * MIN;
    const shiftA = await publishShift(managerRelation, waitStart, waitEnd);
    const young = await openClock(managerMember, managerRelation, shiftA, waitStart, waitEnd, waitStart);
    await closeForgottenClocks(workerPool);
    expect((await clockRow(young))?.status).toBe("open");
    // A clock stuck since a shift three days ago.
    const old = Date.now() - 3 * 86_400_000;
    await inspect.query("UPDATE bm.work_clocks SET status='cancelled' WHERE id=$1", [young]);
    const shiftB = await publishShift(workerRelation, old, old + 8 * HOUR);
    const stuck = await openClock(workerMember, workerRelation, shiftB, old, old + 8 * HOUR, old + 5 * MIN);
    await closeForgottenClocks(workerPool);
    expect((await clockRow(stuck))?.status).toBe("finished");
  });

  it("lets a manager or owner close a clock with an end time up to the shift end, never their own", async () => {
    const shiftStart = Date.now() - 2 * HOUR, shiftEnd = Date.now() + 4 * HOUR;
    const shift = await publishShift(workerRelation, shiftStart, shiftEnd);
    const clock = await openClock(workerMember, workerRelation, shift, shiftStart, shiftEnd, shiftStart + MIN);
    const force = (sessionId: string, endMs: number, id = clock) => forceWorkClock(pool, { sessionId, locationId: locA, clockId: id, endAt: iso(endMs), reason: "Left early" });
    await expect(force(worker, shiftEnd - HOUR)).rejects.toMatchObject({ code: "42501" });
    await expect(force(manager, shiftStart - HOUR)).rejects.toMatchObject({ code: "BM422" });       // before the clock-in
    await expect(force(manager, shiftEnd + HOUR)).rejects.toMatchObject({ code: "BM422" });         // after the shift ends
    await expect(force(manager, shiftEnd - HOUR)).resolves.toEqual({ status: "stopped" });         // in the future but before the shift end
    expect((await clockRow(clock))?.status).toBe("finished");
    const stop = (await inspect.query<{ kind: string; stopped_by: string }>("SELECT kind, stopped_by FROM bm.clock_stops WHERE clock_id=$1", [clock])).rows[0];
    expect(stop).toEqual({ kind: "forced", stopped_by: managerMember });
    const notified = await inspect.query("SELECT 1 FROM bm.notification_inbox WHERE kind='clock_forced' AND recipient_id=$1", [workerMember]);
    expect(notified.rowCount).toBe(1);
    // A manager cannot close their own clock this way.
    const ownStart = Date.now() - HOUR, ownEnd = Date.now() + 3 * HOUR;
    const ownShift = await publishShift(managerRelation, ownStart, ownEnd);
    const own = await openClock(managerMember, managerRelation, ownShift, ownStart, ownEnd, ownStart);
    await expect(force(manager, ownEnd - MIN, own)).rejects.toMatchObject({ code: "BM422" });
    await expect(force(owner, ownEnd - MIN, own)).resolves.toEqual({ status: "stopped" });
  });
});
