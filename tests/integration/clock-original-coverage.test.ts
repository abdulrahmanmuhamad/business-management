import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership, assignLocation, closeForgottenClocks, createDatabasePool,
  createLocation, createScheduleVersion, createTemporaryCoverageGrantForSubject, createTenantFoundation,
  forceWorkClock, provisionIdentity, provisionTenantPrimaryOwner, publishScheduleVersion,
  revokeTemporaryCoverageGrantForSubject, setManagerAccess, startWorkClock
} from "@bm/database";
import { pressedAt } from "../support/own-clock.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL, migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (!runtimeUrl || !migrationUrl || !workerUrl) throw new Error("Clock coverage tests require isolated test database URLs.");
const pool = createDatabasePool(runtimeUrl), inspect = createDatabasePool(migrationUrl), workerPool = createDatabasePool(workerUrl);
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

async function fixture(options: { published?: boolean; past?: boolean } = {}) {
  const tenant = randomUUID(), location = randomUUID(), legalEntity = randomUUID();
  await createTenantFoundation(pool, { tenantId: tenant, legalEntityId: legalEntity, locationId: location,
    tenantName: "Synthetic clock coverage", legalEntityName: "Synthetic LLC", locationName: "Synthetic station",
    locationType: "gas_station", timezone: "UTC", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00", businessDayCutoff: "00:00" });
  const ownerId = await provisionIdentity(pool, { email: `clock-owner-${randomUUID()}@example.test`, name: "Synthetic owner", emailVerified: true });
  await provisionTenantPrimaryOwner(pool, tenant, ownerId);
  async function session(user: string) {
    const id = randomUUID();
    await pool.query(`INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp(),$4)`, [id, user, randomUUID().replaceAll("-", ""), tenant]);
    return id;
  }
  const owner = await session(ownerId);
  async function employee(role: "employee" | "manager" = "employee") {
    const user = await provisionIdentity(pool, { email: `clock-worker-${randomUUID()}@example.test`, name: "Synthetic worker", emailVerified: true });
    const membership = await addTenantMembership(pool, { tenantId: tenant, actorUserId: ownerId, subjectUserId: user, role, idempotencyKey: randomUUID() });
    const relation = await assignLocation(pool, { tenantId: tenant, actorUserId: ownerId, membershipId: membership,
      locationId: location, role, activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    if (role === "manager") await setManagerAccess(pool, { sessionId: owner, locationId: location, membershipId: membership, area: "schedules", on: true });
    return { user, membership, relation, session: await session(user) };
  }
  const subject = await employee();
  const start = iso(Date.now() - (options.past ? 12 : 2) * HOUR), end = iso(Date.now() + (options.past ? -2 : 4) * HOUR);
  let shift = "";
  if (options.published !== false) {
    const draft = await createScheduleVersion(pool, { sessionId: owner, locationId: location, label: "Synthetic overlap", idempotencyKey: randomUUID() });
    await publishScheduleVersion(pool, { sessionId: owner, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(), assignments: [{
        employeeLocationId: subject.relation, localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
        resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0,
        responsibilities: ["operations"], overlapApproved: false
      }] });
    shift = (await inspect.query<{ id: string }>("SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2 AND state='published'", [tenant, subject.relation])).rows[0]?.id ?? "";
    expect(shift).not.toBe("");
  }
  async function coverage(membership = subject.membership) {
    return createTemporaryCoverageGrantForSubject(pool, { sessionId: owner, locationId: location, subjectMembershipId: membership,
      startsAt: start, endsAt: end, actions: ["create"], fields: ["operations.*"], overlapApproved: true,
      reason: "Synthetic approved overlapping coverage", idempotencyKey: randomUUID() });
  }
  const grant = await coverage();
  async function open(kind: "shift" | "coverage" = "coverage") {
    const { id } = (await startWorkClock(pool, { sessionId: subject.session, locationId: location, kind,
      sourceId: kind === "coverage" ? grant.temporaryCoverageGrantId : shift, startedAt: null })).clock;
    await pressedAt(inspect, id, start);
    return id;
  }
  const force = (clock: string, sessionId = owner, endAt = end, locationId = location) => forceWorkClock(pool, {
    sessionId, locationId, clockId: clock, endAt, reason: "Synthetic confirmed end"
  });
  async function otherLocationCoverage() {
    const otherLocation = (await createLocation(pool, { sessionId: owner, legalEntityId: legalEntity, name: "Synthetic second station",
      type: "gas_station", timezone: "UTC", businessDayCutoff: "00:00", currency: "USD",
      pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" }, idempotencyKey: randomUUID() })).id;
    await assignLocation(pool, { tenantId: tenant, actorUserId: ownerId, membershipId: subject.membership, locationId: otherLocation,
      role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID() });
    return createTemporaryCoverageGrantForSubject(pool, { sessionId: owner, locationId: otherLocation,
      subjectMembershipId: subject.membership, startsAt: start, endsAt: end, actions: ["create"], fields: ["operations.*"],
      overlapApproved: true, reason: "Synthetic wrong-location source", idempotencyKey: randomUUID() });
  }
  return { tenant, location, ownerId, owner, subject, employee, start, end, shift, grant, coverage, otherLocationCoverage, open, force };
}

async function saved(clock: string) {
  const result = await inspect.query(`SELECT w.kind AS clock_kind,w.source_id AS clock_source,w.status,w.started_at,w.stopped_at,
      s.kind AS stop_kind,s.source_id AS stop_source,s.stopped_by,g.authorization_basis,g.schedule_authority_id,
      g.original_author_id,g.original_author_kind,r.shift_assignment_id,r.starts_at,r.ends_at,r.actor_user_id,r.notes,
      (SELECT count(*)::integer FROM bm.time_log_revisions h WHERE h.tenant_id=g.tenant_id AND h.time_log_id=g.id) AS revisions
    FROM bm.work_clocks w LEFT JOIN bm.clock_stops s ON s.tenant_id=w.tenant_id AND s.clock_id=w.id
    LEFT JOIN bm.time_logs g ON g.tenant_id=s.tenant_id AND g.id=s.time_log_id
    LEFT JOIN bm.time_log_revisions r ON r.tenant_id=g.tenant_id AND r.id=g.current_revision_id WHERE w.id=$1`, [clock]);
  return result.rows;
}

async function duringClockWait(clock: string, force: () => Promise<unknown>, mutate: () => Promise<void>, coverage?: string) {
  const blocker = await inspect.connect();
  let forcing: Promise<{ ok: boolean; error?: unknown }> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query(coverage ? "SELECT id FROM bm.temporary_coverage_grants WHERE id=$1 FOR UPDATE"
      : "SELECT id FROM bm.work_clocks WHERE id=$1 FOR UPDATE", [coverage ?? clock]);
    const blockerPid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
    forcing = force().then(() => ({ ok: true }), error => ({ ok: false, error }));
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      waiting = (await inspect.query<{ waiting: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE $1::integer=ANY(pg_blocking_pids(pid))) AS waiting`, [blockerPid])).rows[0]?.waiting === true;
      if (waiting) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(waiting).toBe(true);
    await mutate();
    await blocker.query("COMMIT");
    return await forcing;
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    if (forcing) await forcing;
  }
}

async function waitUntilExpired(sql: string, values: readonly unknown[]) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await inspect.query<{ expired: boolean }>(sql, [...values])).rows[0]?.expired) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Synthetic deadline did not expire within the bounded test wait.");
}
afterAll(async () => { await Promise.all([pool.end(), inspect.end(), workerPool.end()]); });

describe("closing clocks retains the original approved source", () => {
  it("forces actual approved coverage overlapping a published shift without replacing its source", async () => {
    const target = await fixture(), clock = await target.open();
    await expect(target.force(clock, target.subject.session)).rejects.toMatchObject({ code: "42501" });
    await expect(target.force(clock, target.owner, iso(Date.parse(target.end) + HOUR))).rejects.toMatchObject({ code: "BM422" });
    expect(await target.force(clock)).toEqual({ status: "stopped" });
    const rows = await saved(clock);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ clock_kind: "coverage", clock_source: target.grant.temporaryCoverageGrantId,
      stop_source: target.grant.temporaryCoverageGrantId, status: "finished", stop_kind: "forced",
      authorization_basis: "temporary_assignment", schedule_authority_id: target.grant.temporaryCoverageGrantId,
      shift_assignment_id: null, actor_user_id: target.ownerId, original_author_kind: "tenant_membership", revisions: 1 });
    expect(rows[0]?.starts_at.toISOString()).toBe(new Date(target.start).toISOString());
    expect(rows[0]?.ends_at.toISOString()).toBe(new Date(target.end).toISOString());
    expect(rows[0]?.stopped_at.toISOString()).toBe(new Date(target.end).toISOString());
    expect(rows[0]?.notes).toContain("Synthetic confirmed end");
    // Preserve the existing finished-clock behavior, with no duplicate history.
    await expect(target.force(clock)).rejects.toMatchObject({ code: "BM404" });
    expect(await saved(clock)).toHaveLength(1);
  });

  it("also closes pure temporary coverage and preserves the published source of shift clocks", async () => {
    const pure = await fixture({ published: false }), pureClock = await pure.open();
    expect(await pure.force(pureClock)).toEqual({ status: "stopped" });
    expect((await saved(pureClock))[0]).toMatchObject({ authorization_basis: "temporary_assignment", schedule_authority_id: pure.grant.temporaryCoverageGrantId });
    const published = await fixture(), shiftClock = await published.open("shift");
    expect(await published.force(shiftClock)).toEqual({ status: "stopped" });
    expect((await saved(shiftClock))[0]).toMatchObject({ authorization_basis: "published_assignment", schedule_authority_id: published.shift,
      shift_assignment_id: published.shift, clock_source: published.shift, stop_source: published.shift });
  });

  it("refuses revoked original coverage even when a published replacement would cover the work", async () => {
    const target = await fixture(), clock = await target.open();
    await revokeTemporaryCoverageGrantForSubject(pool, { sessionId: target.owner, locationId: target.location,
      temporaryCoverageGrantId: target.grant.temporaryCoverageGrantId, expectedVersion: target.grant.version,
      reason: "Synthetic revocation during work", idempotencyKey: randomUUID() });
    await expect(target.force(clock)).rejects.toMatchObject({ code: "BM403" });
    expect((await saved(clock))[0]).toMatchObject({ status: "open", stop_kind: null, authorization_basis: null });
    expect((await inspect.query("SELECT 1 FROM bm.idempotency_records WHERE tenant_id=$1 AND idempotency_key=$2", [target.tenant, `clockstop:${clock}`])).rowCount).toBe(0);
  });

  it("rejects wrong subject, tenant and location source links without falling back to an available shift", async () => {
    const target = await fixture(), clock = await target.open(), other = await target.employee();
    const wrongSubject = await target.coverage(other.membership), wrongLocation = await target.otherLocationCoverage(), foreign = await fixture();
    for (const source of [wrongSubject.temporaryCoverageGrantId, wrongLocation.temporaryCoverageGrantId, foreign.grant.temporaryCoverageGrantId]) {
      // Deliberately corrupt only a disposable fixture to prove a source mismatch
      // cannot be turned into replacement authority by the internal clock path.
      await inspect.query("UPDATE bm.work_clocks SET source_id=$1 WHERE id=$2", [source, clock]);
      await expect(target.force(clock)).rejects.toMatchObject({ code: "BM403" });
      expect((await saved(clock))[0]).toMatchObject({ status: "open", stop_kind: null });
    }
    await inspect.query("UPDATE bm.work_clocks SET source_id=$1 WHERE id=$2", [target.grant.temporaryCoverageGrantId, clock]);
    await expect(target.force(clock, target.owner, target.end, foreign.location)).rejects.toMatchObject({ code: "BM404" });
    expect(await target.force(clock)).toEqual({ status: "stopped" });
  });

  it("rechecks current operator authority and converges simultaneous force attempts to one original history", async () => {
    const target = await fixture(), clock = await target.open();
    await inspect.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1", [target.ownerId]);
    await expect(target.force(clock)).rejects.toMatchObject({ code: "42501" });
    expect((await saved(clock))[0]?.status).toBe("open");
    await inspect.query("UPDATE bm_auth.users SET status='active' WHERE id=$1", [target.ownerId]);
    const results = await Promise.allSettled([target.force(clock), target.force(clock)]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(row => row.status === "rejected")).toHaveLength(1);
    expect((await saved(clock))[0]).toMatchObject({ revisions: 1, stop_source: target.grant.temporaryCoverageGrantId });
    const acl = (await inspect.query<{ app: boolean; worker: boolean }>(`SELECT
      has_function_privilege('bm_app','bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text,text,uuid)','EXECUTE') AS app,
      has_function_privilege('bm_worker','bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text,text,uuid)','EXECUTE') AS worker`)).rows[0];
    expect(acl).toEqual({ app: false, worker: false });
  });

  it("automatically closes expired coverage at its original end with original provenance", async () => {
    const target = await fixture({ past: true }), clock = randomUUID();
    await inspect.query(`INSERT INTO bm.work_clocks(tenant_id,id,location_id,membership_id,employee_location_assignment_id,
      kind,source_id,source_starts_at,source_ends_at,started_at) VALUES($1,$2,$3,$4,$5,'coverage',$6,$7,$8,$7)`,
    [target.tenant, clock, target.location, target.subject.membership, target.subject.relation, target.grant.temporaryCoverageGrantId, target.start, target.end]);
    expect(await closeForgottenClocks(workerPool)).toBeGreaterThanOrEqual(1);
    expect((await saved(clock))[0]).toMatchObject({ status: "finished", stop_kind: "auto", stop_source: target.grant.temporaryCoverageGrantId,
      authorization_basis: "temporary_assignment", schedule_authority_id: target.grant.temporaryCoverageGrantId, shift_assignment_id: null, revisions: 1 });
    expect((await saved(clock))[0]?.ends_at.toISOString()).toBe(new Date(target.end).toISOString());
    expect(await closeForgottenClocks(workerPool)).toBe(0);
  });

  it("refuses an operator suspended while the force request waits for its clock", async () => {
    const target = await fixture(), clock = await target.open();
    const outcome = await duringClockWait(clock, () => target.force(clock), async () => {
      await inspect.query("UPDATE bm_auth.users SET status='suspended' WHERE id=$1", [target.ownerId]);
    });
    expect(outcome).toMatchObject({ ok: false, error: { code: "42501" } });
    expect((await saved(clock))[0]).toMatchObject({ status: "open", stop_kind: null, authorization_basis: null });
    expect((await inspect.query("SELECT 1 FROM bm.idempotency_records WHERE tenant_id=$1 AND idempotency_key=$2", [target.tenant, `clockstop:${clock}`])).rowCount).toBe(0);
  });

  it("refuses logout and a deadline expiring after the force statement began", async () => {
    for (const change of ["logout", "expiry"] as const) {
      const target = await fixture(), clock = await target.open();
      const outcome = await duringClockWait(clock, () => target.force(clock), async () => {
        if (change === "logout") await inspect.query("DELETE FROM bm_auth.sessions WHERE id=$1", [target.owner]);
        else {
          await inspect.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()+interval '100 milliseconds' WHERE id=$1", [target.owner]);
          await waitUntilExpired("SELECT expires_at<=clock_timestamp() AS expired FROM bm_auth.sessions WHERE id=$1", [target.owner]);
        }
      });
      expect(outcome).toMatchObject({ ok: false, error: { code: "42501" } });
      expect((await saved(clock))[0]).toMatchObject({ status: "open", stop_kind: null, authorization_basis: null });
    }
  });

  it("refuses a manager whose schedule permission or membership is revoked during the clock wait", async () => {
    for (const change of ["permission", "membership"] as const) {
      const target = await fixture(), manager = await target.employee("manager"), clock = await target.open();
      const outcome = await duringClockWait(clock, () => target.force(clock, manager.session), async () => {
        if (change === "permission") await setManagerAccess(pool, { sessionId: target.owner, locationId: target.location,
          membershipId: manager.membership, area: "schedules", on: false });
        else await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=clock_timestamp() WHERE tenant_id=$1 AND id=$2", [target.tenant, manager.membership]);
      });
      expect(outcome).toMatchObject({ ok: false, error: { code: "42501" } });
      expect((await saved(clock))[0]).toMatchObject({ status: "open", stop_kind: null, authorization_basis: null });
    }
  });

  it("checks schedule permission deadlines at resume time and permits a still-authorized manager", async () => {
    const expiring = await fixture(), expiringManager = await expiring.employee("manager"), expiringClock = await expiring.open();
    const outcome = await duringClockWait(expiringClock, () => expiring.force(expiringClock, expiringManager.session), async () => {
      await inspect.query(`UPDATE bm.permission_grants SET ends_at=clock_timestamp()+interval '100 milliseconds'
        WHERE tenant_id=$1 AND membership_id=$2 AND feature='schedules' AND revoked_at IS NULL`, [expiring.tenant, expiringManager.membership]);
      await waitUntilExpired(`SELECT bool_and(ends_at<=clock_timestamp()) AS expired FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND feature='schedules' AND revoked_at IS NULL`, [expiring.tenant, expiringManager.membership]);
    });
    expect(outcome).toMatchObject({ ok: false, error: { code: "42501" } });
    expect((await saved(expiringClock))[0]).toMatchObject({ status: "open", stop_kind: null });
    const allowed = await fixture(), manager = await allowed.employee("manager"), clock = await allowed.open();
    expect(await duringClockWait(clock, () => allowed.force(clock, manager.session), async () => {
      expect((await saved(clock))[0]?.status).toBe("open");
    })).toEqual({ ok: true });
    expect((await saved(clock))[0]).toMatchObject({ status: "finished", actor_user_id: manager.user,
      stopped_by: manager.membership, stop_source: allowed.grant.temporaryCoverageGrantId, revisions: 1 });
  });

  it("rolls the complete save back when the session expires during the original coverage lock wait", async () => {
    const target = await fixture(), clock = await target.open();
    await inspect.query("UPDATE bm_auth.sessions SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1", [target.owner]);
    const outcome = await duringClockWait(clock, () => target.force(clock), async () => {
      await waitUntilExpired("SELECT expires_at<=clock_timestamp() AS expired FROM bm_auth.sessions WHERE id=$1", [target.owner]);
    }, target.grant.temporaryCoverageGrantId);
    expect(outcome).toMatchObject({ ok: false, error: { code: "42501" } });
    expect((await saved(clock))[0]).toMatchObject({ status: "open", stop_kind: null, authorization_basis: null });
    expect((await inspect.query("SELECT 1 FROM bm.idempotency_records WHERE tenant_id=$1 AND idempotency_key=$2", [target.tenant, `clockstop:${clock}`])).rowCount).toBe(0);
    expect((await inspect.query("SELECT 1 FROM bm.audit_events WHERE tenant_id=$1 AND action='workforce.clock.forced_stop' AND record_id=$2", [target.tenant, clock])).rowCount).toBe(0);
    const acl = (await inspect.query(`SELECT
      has_function_privilege('bm_app','bm.clock_force_current_authority(uuid,uuid,uuid,uuid,text,uuid)','EXECUTE') AS app,
      has_function_privilege('bm_worker','bm.clock_force_current_authority(uuid,uuid,uuid,uuid,text,uuid)','EXECUTE') AS worker,
      has_function_privilege('bm_app','bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz)','EXECUTE') AS schedule_app,
      has_function_privilege('bm_worker','bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz)','EXECUTE') AS schedule_worker`)).rows[0];
    expect(acl).toEqual({ app: false, worker: false, schedule_app: false, schedule_worker: false });
  });

  it("evaluates manager assignment dates at the explicit current policy instant", async () => {
    const target = await fixture(), manager = await target.employee("manager");
    await inspect.query("UPDATE bm.employee_location_assignments SET active_until=CURRENT_DATE WHERE tenant_id=$1 AND id=$2", [target.tenant, manager.relation]);
    const client = await inspect.connect();
    try {
      await client.query("BEGIN;SET LOCAL ROLE bm_queue_executor");
      const result = (await client.query(`SELECT
        bm.schedule_action_authorized($1,$2,$3,NULL,$4,'view',false,false) AS legacy_today,
        bm.schedule_action_authorized($1,$2,$3,NULL,$4,'view',false,false,clock_timestamp()) AS current_today,
        bm.schedule_action_authorized($1,$2,$3,NULL,$4,'view',false,false,date_trunc('day',clock_timestamp())+interval '1 day 1 hour') AS after_last_day,
        bm.schedule_action_authorized($1,$2,$3,NULL,$4,'view',false,false,date_trunc('day',clock_timestamp())+interval '1 day 1 hour',CURRENT_DATE) AS preserved_legacy_date,
        has_function_privilege('bm_app','bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz,date)','EXECUTE') AS app,
        has_function_privilege('bm_worker','bm.schedule_action_authorized(uuid,uuid,uuid,uuid,uuid,text,boolean,boolean,timestamptz,date)','EXECUTE') AS worker`,
      [target.tenant, manager.user, manager.membership, target.location])).rows[0];
      expect(result).toEqual({ legacy_today: true, current_today: true, after_last_day: false, preserved_legacy_date: true, app: false, worker: false });
      await client.query("ROLLBACK");
    } finally { await client.query("ROLLBACK"); client.release(); }
  });
});
