import {writeTestEvidence} from '../support/test-evidence.js';
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  createTimeLog,
  correctUnscheduledWork,
  correctTimeLog,
  cancelUnscheduledWork,
  listTimeLogs,
  getOwnUnscheduledWork,
  revokePermission,
  requestSupportGrant,
  approveOrExtendSupportGrant,
  revokeSupportGrant,
  createTemporaryCoverageGrantForSubject,
  setEffectiveRate,
  delegatePermission,
  getWeeklyWorkforceComparison,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  reviewUnscheduledWork,
  revokeShiftAssignment,
  submitUnscheduledWork,
  type PublishedAssignmentInput
} from "@bm/database";
import { restrictPartner } from "../support/restricted-partner.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (runtimeUrl === undefined || migrationUrl === undefined) {
  throw new Error("P1-GAP-03 requires isolated test database URLs.");
}
const pool = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationId?: string;
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationId: string;
  readonly otherLocationId: string;
  readonly owner: Actor;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
}

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function fixture(label: string, timezone = "America/New_York"): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const otherLocationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    legalEntityId,
    locationId,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone,
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  await inspector.query(
    `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
        currency_precision,pnc_window_cutoff,business_day_cutoff)
     VALUES ($1,$2,$3,$4,'gas_station',$5,'USD',2,'22:00','04:00')`,
    [tenantId, otherLocationId, legalEntityId, `Synthetic ${label} other`, timezone]
  );
  const userId = await identity(`${label}-owner`);
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  return {
    tenantId,
    legalEntityId,
    locationId,
    otherLocationId,
    owner: { userId, membershipId, sessionId: await session(userId, tenantId) }
  };
}

async function member(target: Fixture, label: string, role: "employee" | "manager" | "partner"): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
  if (role === "partner") await restrictPartner(pool, { tenantId: target.tenantId, ownerUserId: target.owner.userId, membershipId });
  if (role === "partner") return { userId, membershipId, sessionId: await session(userId, target.tenantId) };
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId: target.locationId,
    role,
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return { userId, membershipId, employeeLocationId, sessionId: await session(userId, target.tenantId) };
}

function employeeLocation(actor: Actor): string {
  if (actor.employeeLocationId === undefined) throw new Error("Employee location missing.");
  return actor.employeeLocationId;
}

async function grant(
  target: Fixture,
  subject: Actor,
  feature: "operations" | "schedules",
  actions: readonly ("view" | "create" | "edit")[]
) {
  return delegatePermission(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectMembershipId: subject.membershipId,
    grant: {
      locationId: target.locationId,
      feature,
      actions,
      fields: feature === "operations" ? ["operations.*"] : ["schedule"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
}

async function publish(
  target: Fixture,
  assignments: readonly PublishedAssignmentInput[],
  label: string
) {
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    label,
    idempotencyKey: randomUUID()
  });
  return publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version,
    assignments,
    idempotencyKey: randomUUID()
  });
}

function assignment(employeeLocationId: string, day: 6 | 7 = 6): PublishedAssignmentInput {
  const localDate = `2026-10-0${day}`;
  return {
    employeeLocationId,
    localDate,
    localStartAt: `${localDate}T06:00:00`,
    localEndAt: `${localDate}T18:00:00`,
    resolvedStartAt: `${localDate}T10:00:00Z`,
    resolvedEndAt: `${localDate}T22:00:00Z`,
    startUtcOffsetSeconds: -14400,
    endUtcOffsetSeconds: -14400,
    responsibilities: ["operations"],
    overlapApproved: false
  };
}

async function canonical(label: string) {
  const target = await fixture(label);
  const subject = await member(target, `${label}-employee`, "employee");
  await grant(target, subject, "operations", ["view", "create", "edit"]);
  await grant(target, subject, "schedules", ["view", "create"]);
  const published = await publish(target, [
    assignment(employeeLocation(subject), 6), assignment(employeeLocation(subject), 7)
  ], label);
  const assignmentId = published.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("Canonical assignment missing.");
  const log = await createTimeLog(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    employeeLocationId: employeeLocation(subject),
    shiftAssignmentId: assignmentId,
    startsAt: "2026-10-06T10:15:00Z",
    endsAt: "2026-10-06T21:30:00Z",
    breaks: [{ startsAt: "2026-10-06T16:00:00Z", endsAt: "2026-10-06T16:15:00Z" }],
    notes: "P1-GAP-03 canonical 06:15 to 18:30 local record",
    idempotencyKey: randomUUID()
  });
  // Read-model fixture: append retained historical/imported truth whose end
  // exceeds the plan. The original revision remains immutable and runtime
  // commands continue enforcing coverage at write time.
  const extendedRevisionId = randomUUID();
  await inspector.query(
    `WITH prior AS (
       SELECT * FROM bm.time_log_revisions
        WHERE tenant_id=$1 AND time_log_id=$2 AND version=1
     )
     INSERT INTO bm.time_log_revisions
       (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,
        subject_membership_id,version,actor_user_id,actor_kind,support_grant_id,
        saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,
        monday_week,shift_assignment_id,planned_start,planned_end,worked_seconds,
        worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
     SELECT tenant_id,$3,time_log_id,location_id,employee_location_assignment_id,
            subject_membership_id,2,actor_user_id,actor_kind,support_grant_id,
            saved_at+interval '1 microsecond',starts_at,'2026-10-06T22:30:00Z',
            source_utc_offset_minutes,business_day_id,monday_week,shift_assignment_id,
            planned_start,planned_end,43200,720,0,ARRAY['late','extra']::text[],
            notes,'corrected','active',gen_random_uuid()
       FROM prior`,
    [target.tenantId, log.id, extendedRevisionId]
  );
  await inspector.query(
    `INSERT INTO bm.time_log_breaks
       (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
     VALUES ($1,$2,1,'2026-10-06T16:00:00Z','2026-10-06T16:15:00Z')`,
    [target.tenantId, extendedRevisionId]
  );
  await inspector.query(
    `UPDATE bm.time_logs
        SET current_revision_id=$3,current_version=2,updated_at=updated_at+interval '1 microsecond'
      WHERE tenant_id=$1 AND id=$2`, [target.tenantId, log.id, extendedRevisionId]
  );
  return { target, subject, published, assignmentId, log };
}

afterAll(async () => { await Promise.all([pool.end(), inspector.end()]); });

async function support(target: Fixture, mode: "READ_ONLY" | "FULL") {
  const userId = await identity(`gap03-r1-${mode}`);
  await pool.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [userId]);
  const sessionId = await session(userId, target.tenantId);
  const window = { startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 600_000).toISOString() };
  const requested = await requestSupportGrant(pool, {
    sessionId, administratorId: userId, locationIds: [target.locationId], mode,
    actions: ["view"], fields: ["operations.*", "schedule"], recordTypes: ["operations", "scheduling"],
    ...window, idempotencyKey: randomUUID()
  });
  const approved = await approveOrExtendSupportGrant(pool, {
    sessionId: target.owner.sessionId, grantId: requested.id, expectedVersion: requested.version,
    mode, actions: ["view"], fields: ["operations.*", "schedule"], recordTypes: ["operations", "scheduling"],
    ...window, idempotencyKey: randomUUID()
  });
  await pool.query("UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1", [sessionId, approved.id]);
  return { sessionId, supportGrantId: approved.id, grantVersion: approved.version };
}

function weeklyInput(target: Fixture, sessionId = target.owner.sessionId) {
  return { sessionId, locationId: target.locationId, weekStart: "2026-10-05", subjectSelf: false } as const;
}

function assertSafe(value: unknown) {
  expect(JSON.stringify(value)).not.toMatch(/"(?:notes|reason|payroll|hourly_rate|calculated_pay|pay_subject_id|storage_key|provider|audit|outbox|authority_hash|original_author_id|support_grant_id)":/u);
}

describe("P1-GAP-03 R1 focused proof", () => {
  it("R1-04 includes planned/log Monday starts and excludes exact next-Monday starts and prior Sunday ends", async () => {
    const target = await fixture("r1-exact-plan-boundaries"), subject = await member(target, "r1-boundary-employee", "employee");
    const inputs: PublishedAssignmentInput[] = [
      { employeeLocationId: employeeLocation(subject), localDate: "2026-10-04", localStartAt: "2026-10-04T23:00:00", localEndAt: "2026-10-05T00:00:00", resolvedStartAt: "2026-10-05T03:00:00Z", resolvedEndAt: "2026-10-05T04:00:00Z", startUtcOffsetSeconds: -14400, endUtcOffsetSeconds: -14400, responsibilities: ["operations"], overlapApproved: false },
      { employeeLocationId: employeeLocation(subject), localDate: "2026-10-05", localStartAt: "2026-10-05T00:00:00", localEndAt: "2026-10-05T01:00:00", resolvedStartAt: "2026-10-05T04:00:00Z", resolvedEndAt: "2026-10-05T05:00:00Z", startUtcOffsetSeconds: -14400, endUtcOffsetSeconds: -14400, responsibilities: ["operations"], overlapApproved: false },
      { employeeLocationId: employeeLocation(subject), localDate: "2026-10-12", localStartAt: "2026-10-12T00:00:00", localEndAt: "2026-10-12T01:00:00", resolvedStartAt: "2026-10-12T04:00:00Z", resolvedEndAt: "2026-10-12T05:00:00Z", startUtcOffsetSeconds: -14400, endUtcOffsetSeconds: -14400, responsibilities: ["operations"], overlapApproved: false }
    ];
    const published = await publish(target, inputs, "R1 exact Monday plan boundaries");
    for (const index of [1, 2]) {
      const input = inputs[index];
      if (!input) throw new Error("Boundary plan missing");
      await createTimeLog(pool, { sessionId: target.owner.sessionId, locationId: target.locationId, employeeLocationId: employeeLocation(subject), shiftAssignmentId: published.assignmentIds[index] ?? "", startsAt: input.resolvedStartAt, endsAt: input.resolvedEndAt, breaks: [], notes: "private-boundary", idempotencyKey: randomUUID() });
    }
    for (const weekStart of ["2026-10-05", "2026-10-12"]) {
      const value = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), weekStart });
      expect(value?.summary).toMatchObject({ planned_seconds: "3600.000000", recorded_gross_seconds: "3600.000000", recorded_net_seconds: "3600.000000", row_count: 1 });
      expect(value?.items[0]?.row_id).toBe(published.assignmentIds[weekStart === "2026-10-05" ? 1 : 2]);
    }
    expect((await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), weekStart: "2026-09-28" }))?.summary)
      .toMatchObject({ planned_seconds: "3600.000000", recorded_gross_seconds: "0", row_count: 1 });
  });
  it("R1-08 records natural plans for first/later pages, exact full summary and sparse employees amid unrelated history", async () => {
    const { target, subject, log, assignmentId } = await canonical("r1-volume");
    const sparse = await member(target, "r1-volume-sparse", "employee");
    const request = await submitUnscheduledWork(pool, { sessionId: sparse.sessionId, employeeLocationId: employeeLocation(sparse), startsAt: "2026-10-09T14:00:00Z", endsAt: "2026-10-09T16:00:00Z", breaks: [], reason: "private-volume", idempotencyKey: randomUUID() });
    await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: request.id, expectedVersion: request.version, decision: "approve", notes: "volume", idempotencyKey: randomUUID() });
    await inspector.query(`WITH generated AS MATERIALIZED (SELECT jsonb_populate_record(NULL::bm.shift_assignments,
      to_jsonb(a) || jsonb_build_object('id',gen_random_uuid(),
        'local_assignment_date',date '2026-10-08','local_start_at',timestamp '2026-10-08 06:00'+i*interval '1 minute',
        'local_end_at',timestamp '2026-10-08 06:00'+i*interval '1 minute'+interval '30 minutes',
        'resolved_start_at',timestamptz '2026-10-08 10:00Z'+i*interval '1 minute',
        'resolved_end_at',timestamptz '2026-10-08 10:00Z'+i*interval '1 minute'+interval '30 minutes')) AS record
      FROM bm.shift_assignments a CROSS JOIN generate_series(1,24) i WHERE a.tenant_id=$1 AND a.id=$2) INSERT INTO bm.shift_assignments SELECT (record).* FROM generated`, [target.tenantId, assignmentId]);
    await inspector.query(`WITH generated AS MATERIALIZED (SELECT jsonb_populate_record(NULL::bm.shift_assignments,
      to_jsonb(a) || jsonb_build_object('id',gen_random_uuid(),
        'local_assignment_date',(timestamp '2026-01-01 06:00'+i*interval '1 minute')::date,
        'local_start_at',timestamp '2026-01-01 06:00'+i*interval '1 minute',
        'local_end_at',timestamp '2026-01-01 06:00'+i*interval '1 minute'+interval '12 hours',
        'resolved_start_at',timestamptz '2026-01-01 11:00Z'+i*interval '1 minute',
        'resolved_end_at',timestamptz '2026-01-01 11:00Z'+i*interval '1 minute'+interval '12 hours',
        'start_utc_offset_seconds',-18000,'end_utc_offset_seconds',-18000)) AS record
      FROM bm.shift_assignments a CROSS JOIN generate_series(1,5000) i WHERE a.tenant_id=$1 AND a.id=$2) INSERT INTO bm.shift_assignments SELECT (record).* FROM generated`, [target.tenantId, assignmentId]);
    const client = await inspector.connect();
    try {
      await client.query("BEGIN");
      const prefix = randomUUID();
      await client.query(`WITH generated AS MATERIALIZED (SELECT jsonb_populate_record(NULL::bm.time_logs,
        to_jsonb(l) || jsonb_build_object('id',md5($3||'log'||i)::uuid,'current_revision_id',md5($3||'revision'||i)::uuid,'current_version',1)) AS record
        FROM bm.time_logs l CROSS JOIN generate_series(1,3000) i WHERE l.tenant_id=$1 AND l.id=$2) INSERT INTO bm.time_logs SELECT (record).* FROM generated`, [target.tenantId, log.id, prefix]);
      await client.query(`WITH generated AS MATERIALIZED (SELECT jsonb_populate_record(NULL::bm.time_log_revisions,
        to_jsonb(r) || jsonb_build_object('id',md5($3||'revision'||i)::uuid,'time_log_id',md5($3||'log'||i)::uuid,
          'version',1,'predecessor_revision_id',NULL,'starts_at',timestamptz '2026-01-01 11:15Z'+i*interval '1 minute',
          'ends_at',timestamptz '2026-01-01 23:30Z'+i*interval '1 minute','worked_seconds',44100,
          'worked_whole_minutes',735,'worked_remaining_seconds',0)) AS record
        FROM bm.time_log_revisions r JOIN bm.time_logs l ON l.tenant_id=r.tenant_id AND l.current_revision_id=r.id
        CROSS JOIN generate_series(1,3000) i WHERE l.tenant_id=$1 AND l.id=$2) INSERT INTO bm.time_log_revisions SELECT (record).* FROM generated`, [target.tenantId, log.id, prefix]);
      await client.query(`WITH generated AS MATERIALIZED (SELECT jsonb_populate_record(NULL::bm.unscheduled_work,
        to_jsonb(u) || jsonb_build_object('id',md5($3||'request'||i)::uuid,'current_revision_id',md5($3||'requestrevision'||i)::uuid,'approved_time_log_id',NULL,'current_state','pending')) AS record
        FROM bm.unscheduled_work u CROSS JOIN generate_series(1,3000) i WHERE u.tenant_id=$1 AND u.id=$2) INSERT INTO bm.unscheduled_work SELECT (record).* FROM generated`, [target.tenantId, request.id, prefix]);
      await client.query(`WITH generated AS MATERIALIZED (SELECT jsonb_populate_record(NULL::bm.unscheduled_work_revisions,
        to_jsonb(r) || jsonb_build_object('id',md5($3||'requestrevision'||i)::uuid,'unscheduled_work_id',md5($3||'request'||i)::uuid,'approved_time_log_id',NULL,'state','pending','reviewed_by',NULL,'reviewed_at',NULL,'review_notes',NULL,'change','submitted',
          'starts_at',timestamptz '2025-12-01 12:00Z'+i*interval '1 minute','ends_at',timestamptz '2025-12-01 14:00Z'+i*interval '1 minute')) AS record
        FROM bm.unscheduled_work_revisions r JOIN bm.unscheduled_work u ON u.tenant_id=r.tenant_id AND u.current_revision_id=r.id
        CROSS JOIN generate_series(1,3000) i WHERE u.tenant_id=$1 AND u.id=$2) INSERT INTO bm.unscheduled_work_revisions SELECT (record).* FROM generated`, [target.tenantId, request.id, prefix]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    for (const table of ["shift_assignments", "schedule_versions", "time_logs", "time_log_revisions", "unscheduled_work", "unscheduled_work_revisions", "employee_location_assignments"]) await inspector.query(`ANALYZE bm.${table}`);
    const first = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), limit: 25 });
    if (!first?.next_key) throw new Error("Volume continuation missing");
    const later = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), limit: 25, snapshot: { asOf: first.as_of, headFence: first.head_fence }, after: { sortAt: first.next_key.sort_at, sortKind: first.next_key.sort_kind, rowId: first.next_key.row_id } });
    expect(first.summary.row_count).toBe(28); expect(first.items).toHaveLength(25); expect(later?.items).toHaveLength(3);
    expect(new Set([...first.items, ...(later?.items ?? [])].map(item => item.row_id)).size).toBe(28);
    expect(later?.summary).toEqual(first.summary); expect(later?.next_key).toBeNull();
    const parameters = [target.tenantId, target.locationId, subject.membershipId, false, null, first.week.starts_at, first.week.ends_at, first.as_of, false, false, false, false, false];
    const names = ["context_tenant_id", "context_location_id", "context_membership_id", "subject_self", "requested_employee_location_id", "week_start_at", "week_end_at", "classification_as_of", "can_edit_time", "can_edit_unscheduled", "can_cancel_unscheduled", "can_approve_unscheduled", "has_late_correction_authority"];
    const casts = ["uuid", "uuid", "uuid", "boolean", "uuid", "timestamptz", "timestamptz", "timestamptz", "boolean", "boolean", "boolean", "boolean", "boolean"];
    let body = (await inspector.query<{ prosrc: string }>("SELECT prosrc FROM pg_proc WHERE oid='bm.weekly_workforce_rows(uuid,uuid,uuid,boolean,uuid,timestamptz,timestamptz,timestamptz,boolean,boolean,boolean,boolean,boolean)'::regprocedure")).rows[0]?.prosrc ?? "";
    for (let i = 0; i < names.length; i += 1) body = body.replaceAll(new RegExp(`\\b${names[i]}\\b`, "gu"), `($${i + 1}::${casts[i]})`);
    body = body.trim().replace(/;$/u, "");
    const plans: Record<string, unknown> = {};
    for (const [name, suffix, values] of [
      ["first", "ORDER BY sort_at,sort_kind,row_id LIMIT 26", parameters],
      ["later", "WHERE (sort_at,sort_kind,row_id)>($14::timestamptz,$15::smallint,$16::uuid) ORDER BY sort_at,sort_kind,row_id LIMIT 26", [...parameters, first.next_key.sort_at, first.next_key.sort_kind, first.next_key.row_id]],
      ["summary", "", parameters],
      ["sparse", "ORDER BY sort_at,sort_kind,row_id LIMIT 26", [...parameters.slice(0, 4), employeeLocation(sparse), ...parameters.slice(5)]]
    ] as const) {
      const query = name === "summary" ? `SELECT count(*),sum(planned_seconds),sum(recorded_net_seconds) FROM (${body}) rows` : `SELECT * FROM (${body}) rows ${suffix}`;
      plans[name] = (await inspector.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${query}`, [...values])).rows[0]?.["QUERY PLAN"];
    }
    const counts = (await inspector.query(`SELECT (SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1) assignments,
      (SELECT count(*)::int FROM bm.time_logs WHERE tenant_id=$1) logs,
      (SELECT count(*)::int FROM bm.unscheduled_work WHERE tenant_id=$1) requests`, [target.tenantId])).rows[0];
    expect(counts).toEqual({ assignments: 5026, logs: 3002, requests: 3001 });
    expect(JSON.stringify(plans)).toContain("weekly");

    writeTestEvidence("query-plans.json",{ counts, selected: { assignments: 26, logs: 2, requests: 1, rows: 28 }, traversal: { first: 25, later: 3, complete: true }, plans });
  });
  it("R1-05 direct linked-log correction invokes exception re-review rather than retaining approval", async () => {
    const target = await fixture("r1-direct-rereview"), subject = await member(target, "r1-direct-employee", "employee");
    const request = await submitUnscheduledWork(pool, { sessionId: subject.sessionId, employeeLocationId: employeeLocation(subject), startsAt: "2026-10-08T14:00:00Z", endsAt: "2026-10-08T18:00:00Z", breaks: [], reason: "original-private-reason", idempotencyKey: randomUUID() });
    const approved = await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: request.id, expectedVersion: request.version, decision: "approve", notes: "approval", idempotencyKey: randomUUID() });
    if (!approved.approved_time_log_id) throw new Error("Linked log missing");
    const input = { sessionId: target.owner.sessionId, locationId: target.locationId, timeLogId: approved.approved_time_log_id, expectedVersion: 1, startsAt: "2026-10-08T15:00:00Z", endsAt: "2026-10-08T18:00:00Z", breaks: [], notes: "private-direct-correction", idempotencyKey: randomUUID() };
    const receipt = await correctTimeLog(pool, input);
    const pending = await getWeeklyWorkforceComparison(pool, weeklyInput(target));
    expect(pending?.summary).toMatchObject({ row_count: 1, recorded_net_seconds: "0" });
    expect(pending?.items[0]?.statuses).toEqual(["pending"]);
    expect(await correctTimeLog(pool, input)).toEqual(receipt);
    const detail = await getOwnUnscheduledWork(pool, { sessionId: subject.sessionId, exceptionId: request.id });
    if (!detail) throw new Error("Request detail missing");
    expect(detail.reason).toBe("private-direct-correction");
    const reviewed = await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: request.id, expectedVersion: detail.version, decision: "approve", notes: "reapprove", idempotencyKey: randomUUID() });
    expect(reviewed.approved_time_log_id).toBe(approved.approved_time_log_id);
    expect((await getWeeklyWorkforceComparison(pool, weeklyInput(target)))?.summary).toMatchObject({ row_count: 2, recorded_net_seconds: "10800.000000" });
    expect((await getOwnUnscheduledWork(pool, { sessionId: subject.sessionId, exceptionId: request.id }))?.reason).toBe("private-direct-correction");
    // Reapproval retains the established reviewer-note policy for the log;
    // the correction text remains on the immutable revised request.
    expect((await listTimeLogs(pool, { sessionId: target.owner.sessionId, locationId: target.locationId }))?.items[0]?.notes).toBe("reapprove");
  });
  it.each([
    { name: "Monday inclusive and next Monday exclusive", start: "2026-10-05T04:00:00Z", end: "2026-10-05T05:00:01Z", breaks: [], week: "2026-10-05", gross: "3601.000000", pause: "0", nextGross: "0", nextPause: "0" },
    { name: "next Monday begins only next week", start: "2026-10-12T04:00:00Z", end: "2026-10-12T05:00:00Z", breaks: [], week: "2026-10-05", gross: "0", pause: "0", nextGross: "3600.000000", nextPause: "0" },
    { name: "Sunday overnight break ends inside week", start: "2026-10-05T03:00:00Z", end: "2026-10-05T05:00:00Z", breaks: [{ startsAt: "2026-10-05T03:30:00Z", endsAt: "2026-10-05T04:15:00Z" }], week: "2026-09-28", gross: "3600.000000", pause: "1800.000000", nextGross: "3600.000000", nextPause: "900.000000" },
    { name: "break begins inside and ends after week", start: "2026-10-12T03:00:00Z", end: "2026-10-12T05:00:00Z", breaks: [{ startsAt: "2026-10-12T03:45:00Z", endsAt: "2026-10-12T04:30:00Z" }], week: "2026-10-05", gross: "3600.000000", pause: "900.000000", nextGross: "3600.000000", nextPause: "1800.000000" },
    { name: "multiple clipped breaks and midnight", start: "2026-10-12T02:00:00Z", end: "2026-10-12T06:00:00Z", breaks: [{ startsAt: "2026-10-12T02:30:00Z", endsAt: "2026-10-12T03:00:00Z" }, { startsAt: "2026-10-12T03:30:00Z", endsAt: "2026-10-12T04:15:00Z" }, { startsAt: "2026-10-12T04:30:00Z", endsAt: "2026-10-12T05:00:00Z" }], week: "2026-10-05", gross: "7200.000000", pause: "3600.000000", nextGross: "7200.000000", nextPause: "2700.000000" }
  ])("R1-04 clips $name with adjacent-week conservation and exact seconds", async (testCase) => {
    const target = await fixture(`r1-clip-${testCase.name}`), subject = await member(target, "r1-clip-employee", "employee");
    const request = await submitUnscheduledWork(pool, { sessionId: subject.sessionId, employeeLocationId: employeeLocation(subject), startsAt: testCase.start, endsAt: testCase.end, breaks: testCase.breaks, reason: "private-edge", idempotencyKey: randomUUID() });
    await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: request.id, expectedVersion: request.version, decision: "approve", notes: "edge", idempotencyKey: randomUUID() });
    const nextWeek = new Date(Date.parse(`${testCase.week}T00:00:00Z`) + 7 * 86400_000).toISOString().slice(0, 10);
    const first = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), weekStart: testCase.week });
    const second = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), weekStart: nextWeek });
    expect(first?.summary).toMatchObject({ recorded_gross_seconds: testCase.gross, break_seconds: testCase.pause });
    expect(second?.summary).toMatchObject({ recorded_gross_seconds: testCase.nextGross, break_seconds: testCase.nextPause });
    const seconds = (s: string | undefined) => BigInt((s ?? "0").split(".")[0] ?? "0");
    const gross = BigInt((Date.parse(testCase.end) - Date.parse(testCase.start)) / 1000);
    const breaks = testCase.breaks.reduce((sum, item) => sum + BigInt((Date.parse(item.endsAt) - Date.parse(item.startsAt)) / 1000), 0n);
    expect(seconds(first?.summary.recorded_gross_seconds) + seconds(second?.summary.recorded_gross_seconds)).toBe(gross);
    expect(seconds(first?.summary.break_seconds) + seconds(second?.summary.break_seconds)).toBe(breaks);
    expect(seconds(first?.summary.recorded_net_seconds) + seconds(second?.summary.recorded_net_seconds)).toBe(gross - breaks);
  });

  it.each([
    { name: "spring", week: "2026-03-02", start: "2026-03-08T05:30:00Z", end: "2026-03-08T08:30:00Z", weekSeconds: 601200 },
    { name: "fall", week: "2026-10-26", start: "2026-11-01T04:30:00Z", end: "2026-11-01T08:30:00Z", weekSeconds: 608400 }
  ])("R1-04 uses authoritative New York $name DST bounds", async (testCase) => {
    const target = await fixture(`r1-dst-${testCase.name}`), subject = await member(target, "r1-dst-employee", "employee");
    const request = await submitUnscheduledWork(pool, { sessionId: subject.sessionId, employeeLocationId: employeeLocation(subject), startsAt: testCase.start, endsAt: testCase.end, breaks: [], reason: "dst", idempotencyKey: randomUUID() });
    await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: request.id, expectedVersion: request.version, decision: "approve", notes: "dst", idempotencyKey: randomUUID() });
    const value = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), weekStart: testCase.week });
    if (!value) throw new Error("DST weekly projection missing");
    expect((Date.parse(value.week.ends_at) - Date.parse(value.week.starts_at)) / 1000).toBe(testCase.weekSeconds);
    expect(BigInt(value.summary.recorded_net_seconds.split(".")[0] ?? "0")).toBe(BigInt((Date.parse(testCase.end) - Date.parse(testCase.start)) / 1000));
  });

  it("R1-04 classifies upcoming, in-progress and completed no-log plans; private rates cannot influence a frozen weekly result", async () => {
    const { target, subject } = await canonical("r1-clock-payroll");
    const first = await getWeeklyWorkforceComparison(pool, weeklyInput(target));
    if (!first) throw new Error("Clock fixture missing");
    for (const [asOf, status] of [["2026-10-07T09:59:59Z", "upcoming"], ["2026-10-07T10:00:00Z", "in_progress"], ["2026-10-07T22:00:00Z", "no_submitted_log"]] as const) {
      const page = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), snapshot: { asOf, headFence: first.head_fence }, after: { sortAt: "2000-01-01T00:00:00Z", sortKind: 1, rowId: randomUUID() } });
      const row = page?.items.find(item => item.recorded === null);
      expect(row?.statuses).toEqual([status]);
    }
    const input = { ...weeklyInput(target), snapshot: { asOf: first.as_of, headFence: first.head_fence }, after: { sortAt: "2000-01-01T00:00:00Z", sortKind: 1 as const, rowId: randomUUID() } };
    await setEffectiveRate(pool, { sessionId: target.owner.sessionId, locationId: target.locationId, employeeLocationId: employeeLocation(subject), effectiveFrom: "2026-01-01T00:00:00Z", hourlyRate: "73.125", currency: "USD", effectiveUntil: null, idempotencyKey: randomUUID() });
    expect(await getWeeklyWorkforceComparison(pool, input)).toEqual(first);
  });
  it("R1-01 hidden-only synthetic variants leave the public projection identical for manager and both support modes", async () => {
    const { target, subject, log } = await canonical("r1-invariance");
    const manager = await member(target, "r1-invariance-manager", "manager");
    await grant(target, manager, "operations", ["view"]);
    await grant(target, manager, "schedules", ["view"]);
    const request = await submitUnscheduledWork(pool, { sessionId: subject.sessionId, employeeLocationId: employeeLocation(subject), startsAt: "2026-10-09T14:00:00Z", endsAt: "2026-10-09T15:00:00Z", breaks: [], reason: "private-original-reason", idempotencyKey: randomUUID() });
    const actors = [manager, await support(target, "READ_ONLY"), await support(target, "FULL")];
    const inputs = actors.map(actor => ({ ...weeklyInput(target, actor.sessionId), ...("supportGrantId" in actor ? { supportGrantId: actor.supportGrantId } : {}) }));
    const before = await Promise.all(inputs.map(input => getWeeklyWorkforceComparison(pool, input)));
    // Synthetic read-model alternatives append immutable rows and preserve the
    // public head version. No runtime correction, history rewrite or trigger
    // bypass. Normal corrections change versions and deliberately fence cursors.
    const logRevision = randomUUID(), requestRevision = randomUUID();
    await inspector.query(`INSERT INTO bm.time_log_revisions SELECT (jsonb_populate_record(NULL::bm.time_log_revisions,
      to_jsonb(r) || jsonb_build_object('id',$3::uuid,'version',3,'notes','private-changed-notes'))).* FROM bm.time_log_revisions r JOIN bm.time_logs l ON l.tenant_id=r.tenant_id AND l.current_revision_id=r.id WHERE l.tenant_id=$1 AND l.id=$2`, [target.tenantId, log.id, logRevision]);
    await inspector.query(`INSERT INTO bm.time_log_breaks SELECT tenant_id,$3::uuid,ordinal,starts_at,ends_at FROM bm.time_log_breaks WHERE tenant_id=$1 AND time_log_revision_id=(SELECT current_revision_id FROM bm.time_logs WHERE tenant_id=$1 AND id=$2)`, [target.tenantId, log.id, logRevision]);
    await inspector.query(`INSERT INTO bm.unscheduled_work_revisions SELECT (jsonb_populate_record(NULL::bm.unscheduled_work_revisions,
      to_jsonb(r) || jsonb_build_object('id',$3::uuid,'version',2,'reason','private-changed-reason'))).* FROM bm.unscheduled_work_revisions r JOIN bm.unscheduled_work u ON u.tenant_id=r.tenant_id AND u.current_revision_id=r.id WHERE u.tenant_id=$1 AND u.id=$2`, [target.tenantId, request.id, requestRevision]);
    await inspector.query("UPDATE bm.time_logs SET current_revision_id=$3 WHERE tenant_id=$1 AND id=$2", [target.tenantId, log.id, logRevision]);
    await inspector.query("UPDATE bm.unscheduled_work SET current_revision_id=$3 WHERE tenant_id=$1 AND id=$2", [target.tenantId, request.id, requestRevision]);
    const after = await Promise.all(inputs.map(input => getWeeklyWorkforceComparison(pool, input)));
    for (let i = 0; i < before.length; i += 1) {
      expect(after[i]?.items).toEqual(before[i]?.items);
      expect(after[i]?.summary).toEqual(before[i]?.summary);
      expect(after[i]?.employees).toEqual(before[i]?.employees);
      assertSafe(after[i]?.items);
    }
    // The independent detail path still returns the authorized private content.
    expect((await getOwnUnscheduledWork(pool, { sessionId: subject.sessionId, exceptionId: request.id }))?.reason).toBe("private-changed-reason");
    expect((await getOwnUnscheduledWork(pool, { sessionId: manager.sessionId, exceptionId: request.id }))).toBeNull();
    expect((await listTimeLogs(pool, { sessionId: target.owner.sessionId, locationId: target.locationId }))?.items[0]?.notes).toBe("private-changed-notes");
  });
  it("R1-03 resolves owner, partner, exact manager, employee, support, forged and revoked scopes from the database", async () => {
    const { target, subject } = await canonical("r1-matrix");
    const partner = await member(target, "r1-partner", "partner");
    expect(await getWeeklyWorkforceComparison(pool, weeklyInput(target, partner.sessionId))).toBeNull();
    await grant(target, partner, "operations", ["view"]);
    await grant(target, partner, "schedules", ["view"]);
    const manager = await member(target, "r1-manager", "manager");
    const ordinary = await member(target, "r1-ordinary", "manager");
    const coworker = await member(target, "r1-coworker", "employee");
    await grant(target, manager, "operations", ["view"]);
    const scheduleGrant = await grant(target, manager, "schedules", ["view"]);
    const readOnly = await support(target, "READ_ONLY");
    const full = await support(target, "FULL");
    for (const actor of [target.owner, partner, manager, readOnly, full]) {
      const page = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, actor.sessionId), ...("supportGrantId" in actor ? { supportGrantId: actor.supportGrantId } : {}) });
      expect(page?.summary.row_count, actor.sessionId).toBe(2);
      assertSafe(page?.items);
    }
    for (const actor of [ordinary, subject, coworker]) {
      expect(await getWeeklyWorkforceComparison(pool, weeklyInput(target, actor.sessionId))).toBeNull();
    }
    expect(await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, subject.sessionId), subjectSelf: true, employeeLocationId: employeeLocation(coworker) })).toBeNull();
    expect(await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, subject.sessionId), subjectSelf: true, employeeLocationId: subject.membershipId })).toBeNull();
    expect(await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, manager.sessionId), locationId: target.otherLocationId })).toBeNull();
    const otherTenant = await fixture("r1-other-tenant");
    expect(await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, manager.sessionId), locationId: otherTenant.locationId })).toBeNull();
    expect(await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), employeeLocationId: randomUUID() })).toBeNull();
    const adminId = await identity("r1-admin-no-grant");
    await pool.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [adminId]);
    await expect(getWeeklyWorkforceComparison(pool, weeklyInput(target, await session(adminId, target.tenantId)))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(submitUnscheduledWork(pool, {
      sessionId: readOnly.sessionId, supportGrantId: readOnly.supportGrantId,
      locationId: target.locationId, employeeLocationId: employeeLocation(subject),
      startsAt: "2026-10-09T10:00:00Z", endsAt: "2026-10-09T11:00:00Z", breaks: [], reason: "denied", idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const first = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, manager.sessionId), limit: 1 });
    if (!first?.next_key) throw new Error("Matrix cursor missing");
    await revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: scheduleGrant, expectedVersion: 1, idempotencyKey: randomUUID() });
    expect(await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, manager.sessionId), limit: 1,
      snapshot: { asOf: first.as_of, headFence: first.head_fence }, after: { sortAt: first.next_key.sort_at, sortKind: first.next_key.sort_kind, rowId: first.next_key.row_id } })).toBeNull();
    await revokeSupportGrant(pool, { sessionId: target.owner.sessionId, grantId: full.supportGrantId, expectedVersion: full.grantVersion, idempotencyKey: randomUUID() });
    await expect(getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, full.sessionId), supportGrantId: full.supportGrantId })).resolves.toBeNull();
    // Authoritative database clock, no sleep: the exact expiry instant is closed.
    const expiredId = randomUUID();
    await inspector.query(`INSERT INTO bm.support_grants SELECT (jsonb_populate_record(NULL::bm.support_grants,
      to_jsonb(s) || jsonb_build_object('id',$2::uuid,'ends_at',statement_timestamp()))).* FROM bm.support_grants s WHERE id=$1`, [readOnly.supportGrantId, expiredId]);
    await pool.query("UPDATE bm_auth.sessions SET selected_support_grant_id=$2 WHERE id=$1", [readOnly.sessionId, expiredId]);
    await expect(getWeeklyWorkforceComparison(pool, { ...weeklyInput(target, readOnly.sessionId), supportGrantId: expiredId })).resolves.toBeNull();
  });

  it("R1-05 request correction removes the approved linked interval until reapproval without double counting or history loss", async () => {
    const target = await fixture("r1-rereview"), subject = await member(target, "r1-rereview-employee", "employee");
    const request = await submitUnscheduledWork(pool, { sessionId: subject.sessionId, employeeLocationId: employeeLocation(subject), startsAt: "2026-10-08T14:00:00Z", endsAt: "2026-10-08T18:00:00Z", breaks: [], reason: "private-rereview", idempotencyKey: randomUUID() });
    expect((await getWeeklyWorkforceComparison(pool, weeklyInput(target)))?.summary.recorded_net_seconds).toBe("0");
    const approved = await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: request.id, expectedVersion: request.version, decision: "approve", notes: "private-review", idempotencyKey: randomUUID() });
    const before = (await inspector.query("SELECT first_saved_at,editable_until,original_author_id FROM bm.time_logs WHERE tenant_id=$1 AND id=$2", [target.tenantId, approved.approved_time_log_id])).rows;
    expect((await getWeeklyWorkforceComparison(pool, weeklyInput(target)))?.summary.recorded_net_seconds).toBe("14400.000000");
    const corrected = await correctUnscheduledWork(pool, { sessionId: subject.sessionId, exceptionId: request.id, expectedVersion: approved.version, startsAt: "2026-10-08T15:00:00Z", endsAt: "2026-10-08T18:00:00Z", breaks: [], reason: "private-correction", idempotencyKey: randomUUID() });
    const pending = await getWeeklyWorkforceComparison(pool, weeklyInput(target));
    expect(pending?.summary).toMatchObject({ row_count: 1, recorded_net_seconds: "0" });
    expect(pending?.items[0]?.statuses).toEqual(["pending"]);
    const reapproved = await reviewUnscheduledWork(pool, { sessionId: target.owner.sessionId, exceptionId: request.id, expectedVersion: corrected.version, decision: "approve", notes: "reapprove", idempotencyKey: randomUUID() });
    expect(reapproved.approved_time_log_id).toBe(approved.approved_time_log_id);
    const final = await getWeeklyWorkforceComparison(pool, weeklyInput(target));
    expect(final?.summary).toMatchObject({ row_count: 2, recorded_net_seconds: "10800.000000" });
    assertSafe(final?.items);
    expect((await inspector.query("SELECT first_saved_at,editable_until,original_author_id FROM bm.time_logs WHERE tenant_id=$1 AND id=$2", [target.tenantId, approved.approved_time_log_id])).rows).toEqual(before);
    const facts = (await inspector.query(`SELECT (SELECT count(*)::int FROM bm.time_logs WHERE tenant_id=$1) logs,
      (SELECT count(*)::int FROM bm.time_log_revisions WHERE tenant_id=$1) revisions,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND record_type='time_log') audit,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND aggregate_type='time_log') outbox`, [target.tenantId])).rows[0];
    expect(facts).toEqual({ logs: 1, revisions: 3, audit: 3, outbox: 3 });
    await cancelUnscheduledWork(pool, { sessionId: subject.sessionId, exceptionId: request.id, expectedVersion: reapproved.version, notes: "cancel", idempotencyKey: randomUUID() });
    expect((await getWeeklyWorkforceComparison(pool, weeklyInput(target)))?.summary.recorded_net_seconds).toBe("0");
    expect((await getOwnUnscheduledWork(pool, { sessionId: subject.sessionId, exceptionId: request.id }))?.reason).toBe("private-correction");
    expect((await listTimeLogs(pool, { sessionId: target.owner.sessionId, locationId: target.locationId }))?.items).toHaveLength(0);
  });

  it("R1-06 refuses changed coverage and employee labels behind an actual version fence", async () => {
    for (const change of ["coverage", "label"] as const) {
      const { target, subject } = await canonical(`r1-fence-${change}`);
      const first = await getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), limit: 1 });
      if (!first?.next_key) throw new Error("Fence continuation missing");
      if (change === "coverage") await createTemporaryCoverageGrantForSubject(pool, { sessionId: target.owner.sessionId, locationId: target.locationId, subjectMembershipId: subject.membershipId, startsAt: "2026-10-09T10:00:00Z", endsAt: "2026-10-09T11:00:00Z", actions: ["create"], fields: ["operations.*"], reason: "private-coverage", idempotencyKey: randomUUID() });
      else await inspector.query("UPDATE bm_auth.users SET name='Changed synthetic label' WHERE id=$1", [subject.userId]);
      await expect(getWeeklyWorkforceComparison(pool, { ...weeklyInput(target), limit: 1,
        snapshot: { asOf: first.as_of, headFence: first.head_fence }, after: { sortAt: first.next_key.sort_at, sortKind: first.next_key.sort_kind, rowId: first.next_key.row_id } })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
    }
  });
});

describe("P1-GAP-03 weekly planned-versus-recorded workforce", () => {
  it("R1 regression: minimum weekly viewer cannot receive private notes or request reasons", async () => {
    const { target, subject } = await canonical("gap03-r1-private");
    const manager = await member(target, "gap03-r1-viewer", "manager");
    await grant(target, manager, "operations", ["view"]);
    await grant(target, manager, "schedules", ["view"]);
    const privateReason = `private-request-${randomUUID()}`;
    await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId, employeeLocationId: employeeLocation(subject),
      startsAt: "2026-10-08T14:00:00Z", endsAt: "2026-10-08T16:00:00Z",
      breaks: [], reason: privateReason, idempotencyKey: randomUUID()
    });
    const response = await getWeeklyWorkforceComparison(pool, {
      sessionId: manager.sessionId, locationId: target.locationId,
      weekStart: "2026-10-05", subjectSelf: false
    });
    expect(response?.summary.row_count).toBe(3);
    const serialized = JSON.stringify(response?.items);
    expect(serialized).not.toContain("P1-GAP-03 canonical 06:15 to 18:30 local record");
    expect(serialized).not.toContain(privateReason);
    expect(serialized).not.toMatch(/"(?:notes|reason)":/u);
  });
  it("computes the canonical exact comparison for management and self without attendance claims", async () => {
    const { target, subject } = await canonical("gap03-canonical");
    const management = await getWeeklyWorkforceComparison(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false
    });
    expect(management).not.toBeNull();
    expect(management?.summary).toMatchObject({
      planned_seconds: "86400.000000",
      recorded_gross_seconds: "44100.000000",
      break_seconds: "900.000000",
      recorded_net_seconds: "43200.000000",
      gross_variance_seconds: "-42300.000000",
      net_variance_seconds: "-43200.000000",
      row_count: 2,
      complete: true,
      attendance_claim: false
    });
    const recorded = management?.items.find((item) => item.statuses instanceof Array && item.statuses.includes("recorded"));
    expect(recorded).toMatchObject({
      employee_location_id: employeeLocation(subject),
      statuses: expect.arrayContaining(["recorded", "late_start", "extra_recorded_time"]),
      differences: {
        start_seconds: "900.000000",
        end_seconds: "1800.000000",
        gross_variance_seconds: "900.000000",
        net_variance_seconds: "0.000000"
      }
    });
    expect(management?.items).toContainEqual(expect.objectContaining({
      statuses: expect.arrayContaining(["no_submitted_log"]),
      recorded: null,
      differences: null
    }));

    const self = await getWeeklyWorkforceComparison(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: true
    });
    expect(self?.scope).toBe("self");
    expect(self?.items.every((item) => item.employee_label === "You")).toBe(true);
    expect(self?.summary).toEqual(management?.summary);
    await expect(getWeeklyWorkforceComparison(pool, {
      sessionId: subject.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false
    })).resolves.toBeNull();
  });

  it("requires both operations and schedule view, enforces filters, and binds stable pages to source heads", async () => {
    const { target, subject } = await canonical("gap03-pages");
    const manager = await member(target, "gap03-pages-manager", "manager");
    await grant(target, manager, "operations", ["view"]);
    await expect(getWeeklyWorkforceComparison(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false
    })).resolves.toBeNull();
    await grant(target, manager, "schedules", ["view"]);

    const first = await getWeeklyWorkforceComparison(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false,
      limit: 1
    });
    expect(first?.summary.row_count).toBe(2);
    expect(first?.items).toHaveLength(1);
    expect(first?.next_key).not.toBeNull();
    if (first === null || first.next_key === null) throw new Error("Expected a weekly continuation.");
    const second = await getWeeklyWorkforceComparison(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false,
      limit: 1,
      snapshot: { asOf: first.as_of, headFence: first.head_fence },
      after: {
        sortAt: first.next_key.sort_at,
        sortKind: first.next_key.sort_kind,
        rowId: first.next_key.row_id
      }
    });
    expect(second?.items).toHaveLength(1);
    expect(second?.items[0]?.row_id).not.toBe(first.items[0]?.row_id);

    const filtered = await getWeeklyWorkforceComparison(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false,
      employeeLocationId: employeeLocation(subject),
      statuses: ["no_submitted_log"]
    });
    expect(filtered?.summary).toMatchObject({ row_count: 1, planned_seconds: "43200.000000", recorded_gross_seconds: "0" });
    expect(filtered?.items).toHaveLength(1);

    await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId: employeeLocation(subject),
      startsAt: "2026-10-08T14:00:00Z",
      endsAt: "2026-10-08T16:00:00Z",
      breaks: [],
      reason: "Synthetic page-head mutation",
      idempotencyKey: randomUUID()
    });
    await expect(getWeeklyWorkforceComparison(pool, {
      sessionId: manager.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false,
      limit: 1,
      snapshot: { asOf: first.as_of, headFence: first.head_fence },
      after: {
        sortAt: first.next_key.sort_at,
        sortKind: first.next_key.sort_kind,
        rowId: first.next_key.row_id
      }
    })).rejects.toMatchObject({ conflictKind: "STATE_CONFLICT" });
  });

  it("counts an approved unscheduled linked log once and retains request state separately", async () => {
    const target = await fixture("gap03-unscheduled");
    const subject = await member(target, "gap03-unscheduled-employee", "employee");
    const request = await submitUnscheduledWork(pool, {
      sessionId: subject.sessionId,
      employeeLocationId: employeeLocation(subject),
      startsAt: "2026-10-08T14:00:00Z",
      endsAt: "2026-10-08T18:00:00Z",
      breaks: [],
      reason: "Synthetic forgotten clock submission",
      idempotencyKey: randomUUID()
    });
    const pending = await getWeeklyWorkforceComparison(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false
    });
    expect(pending?.summary).toMatchObject({ recorded_gross_seconds: "0", row_count: 1 });
    expect(pending?.items[0]).toMatchObject({ kind: "unscheduled_request", statuses: ["pending"] });

    const approved = await reviewUnscheduledWork(pool, {
      sessionId: target.owner.sessionId,
      exceptionId: request.id,
      expectedVersion: request.version,
      decision: "approve",
      notes: "Synthetic approval",
      idempotencyKey: randomUUID()
    });
    expect(approved.approved_time_log_id).toEqual(expect.any(String));
    const comparison = await getWeeklyWorkforceComparison(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false
    });
    expect(comparison?.summary).toMatchObject({
      recorded_gross_seconds: "14400.000000",
      recorded_net_seconds: "14400.000000",
      row_count: 2
    });
    expect(comparison?.items).toContainEqual(expect.objectContaining({ kind: "unscheduled_request", statuses: ["approved"] }));
    expect(comparison?.items).toContainEqual(expect.objectContaining({
      kind: "recorded",
      statuses: expect.arrayContaining(["recorded", "approved_exception"])
    }));
  });

  it("uses current effective schedules, preserves original plan context, clips week edges, and handles DST elapsed time", async () => {
    const changed = await canonical("gap03-current-plan");
    await revokeShiftAssignment(pool, {
      sessionId: changed.target.owner.sessionId,
      assignmentId: changed.assignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: changed.published.version,
      reason: "Synthetic effective schedule change",
      idempotencyKey: randomUUID()
    });
    const current = await getWeeklyWorkforceComparison(pool, {
      sessionId: changed.target.owner.sessionId,
      locationId: changed.target.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false
    });
    expect(current?.summary).toMatchObject({ planned_seconds: "43200.000000", recorded_gross_seconds: "44100.000000" });
    expect(current?.items).toContainEqual(expect.objectContaining({
      kind: "recorded",
      statuses: expect.arrayContaining(["recorded", "plan_context_changed"]),
      planned: expect.objectContaining({ context: "original_recorded_plan_not_current_effective" })
    }));

    const edge = await fixture("gap03-edge");
    const edgeEmployee = await member(edge, "gap03-edge-employee", "employee");
    await publish(edge, [{
      employeeLocationId: employeeLocation(edgeEmployee),
      localDate: "2026-10-04",
      localStartAt: "2026-10-04T23:00:00",
      localEndAt: "2026-10-05T01:00:00",
      resolvedStartAt: "2026-10-05T03:00:00Z",
      resolvedEndAt: "2026-10-05T05:00:00Z",
      startUtcOffsetSeconds: -14400,
      endUtcOffsetSeconds: -14400,
      responsibilities: ["operations"],
      overlapApproved: false
    }], "gap03 edge schedule");
    const clipped = await getWeeklyWorkforceComparison(pool, {
      sessionId: edge.owner.sessionId,
      locationId: edge.locationId,
      weekStart: "2026-10-05",
      subjectSelf: false
    });
    expect(clipped?.summary.planned_seconds).toBe("3600.000000");

    const fall = await fixture("gap03-fall");
    const fallEmployee = await member(fall, "gap03-fall-employee", "employee");
    await publish(fall, [{
      employeeLocationId: employeeLocation(fallEmployee),
      localDate: "2026-11-01",
      localStartAt: "2026-11-01T00:30:00",
      localEndAt: "2026-11-01T02:30:00",
      resolvedStartAt: "2026-11-01T04:30:00Z",
      resolvedEndAt: "2026-11-01T07:30:00Z",
      startUtcOffsetSeconds: -14400,
      endUtcOffsetSeconds: -18000,
      responsibilities: ["operations"],
      overlapApproved: false
    }], "gap03 fall schedule");
    const fallWeek = await getWeeklyWorkforceComparison(pool, {
      sessionId: fall.owner.sessionId,
      locationId: fall.locationId,
      weekStart: "2026-10-26",
      subjectSelf: false
    });
    expect(Date.parse(fallWeek?.week.ends_at ?? "") - Date.parse(fallWeek?.week.starts_at ?? "")).toBe(169 * 60 * 60 * 1000);
    expect(fallWeek?.summary.planned_seconds).toBe("10800.000000");

    const spring = await fixture("gap03-spring");
    const springEmployee = await member(spring, "gap03-spring-employee", "employee");
    await publish(spring, [{
      employeeLocationId: employeeLocation(springEmployee),
      localDate: "2026-03-08",
      localStartAt: "2026-03-08T01:30:00",
      localEndAt: "2026-03-08T03:30:00",
      resolvedStartAt: "2026-03-08T06:30:00Z",
      resolvedEndAt: "2026-03-08T07:30:00Z",
      startUtcOffsetSeconds: -18000,
      endUtcOffsetSeconds: -14400,
      responsibilities: ["operations"],
      overlapApproved: false
    }], "gap03 spring schedule");
    const springWeek = await getWeeklyWorkforceComparison(pool, {
      sessionId: spring.owner.sessionId,
      locationId: spring.locationId,
      weekStart: "2026-03-02",
      subjectSelf: false
    });
    expect(Date.parse(springWeek?.week.ends_at ?? "") - Date.parse(springWeek?.week.starts_at ?? "")).toBe(167 * 60 * 60 * 1000);
    expect(springWeek?.summary.planned_seconds).toBe("3600.000000");
  });
});
