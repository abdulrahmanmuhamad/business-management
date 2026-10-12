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

async function member(target: Fixture, label: string, role: "employee" | "manager"): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role,
    idempotencyKey: randomUUID()
  });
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
      fields: feature === "operations" ? ["operations.*", "payroll"] : ["schedule"],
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

describe("P1-GAP-03 weekly planned-versus-recorded workforce", () => {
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
