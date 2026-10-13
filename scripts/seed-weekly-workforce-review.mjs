import { randomUUID } from "node:crypto";
import {
  addTenantMembership,
  assignLocation,
  cancelOwnUnscheduledWork,
  createDatabasePool,
  createScheduleVersion,
  createTenantFoundation,
  createTimeLog,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  reviewUnscheduledWork,
  submitUnscheduledWork,
  withTenantTransaction
} from "../packages/database/dist/index.js";
import { loadEnvironment, requireLocalInfrastructure } from "./environment.mjs";

loadEnvironment();
requireLocalInfrastructure(process.env);
if (process.env.BM_ENV !== "development") throw new Error("The weekly workforce review fixture is development-only.");
if (!process.env.DATABASE_URL || !process.env.MIGRATION_DATABASE_URL) throw new Error("Local database URLs are required.");

const ids = {
  tenant: "00000000-0000-4000-8000-000000000970",
  entity: "00000000-0000-4000-8000-000000000971",
  locationA: "00000000-0000-4000-8000-000000000972",
  locationB: "00000000-0000-4000-8000-000000000973",
  owner: "00000000-0000-4000-8000-000000000974",
  manager: "00000000-0000-4000-8000-000000000975",
  employeeA: "00000000-0000-4000-8000-000000000976",
  employeeB: "00000000-0000-4000-8000-000000000977"
};
const accounts = [
  { id: ids.owner, email: "gap03-owner@example.invalid", name: "GAP03 Review Owner", role: "primary_owner" },
  { id: ids.manager, email: "gap03-manager@example.invalid", name: "GAP03 Review Manager", role: "manager" },
  { id: ids.employeeA, email: "gap03-employee-a@example.invalid", name: "GAP03 Employee A", role: "employee" },
  { id: ids.employeeB, email: "gap03-employee-b@example.invalid", name: "GAP03 Employee B", role: "employee" }
];
const runtime = createDatabasePool(process.env.DATABASE_URL);
const inspector = createDatabasePool(process.env.MIGRATION_DATABASE_URL);

async function count(sql, values) {
  return Number((await inspector.query(sql, values)).rows[0]?.count ?? 0);
}
async function employeeLocation(membershipId, locationId) {
  return (await inspector.query(
    "SELECT id FROM bm.employee_location_assignments WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3",
    [ids.tenant, membershipId, locationId]
  )).rows[0]?.id;
}
async function session(userId) {
  const id = randomUUID();
  await runtime.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), ids.tenant]
  );
  return id;
}
function localDate(day) { return `2026-10-${String(day).padStart(2, "0")}`; }
function assignment(employeeLocationId, day, localStart, localEnd, utcStart, utcEnd) {
  const date = localDate(day);
  return {
    employeeLocationId,
    localDate: date,
    localStartAt: `${date}T${localStart}`,
    localEndAt: `${date}T${localEnd}`,
    resolvedStartAt: `${date}T${utcStart}Z`,
    resolvedEndAt: `${date}T${utcEnd}Z`,
    startUtcOffsetSeconds: -14400,
    endUtcOffsetSeconds: -14400,
    responsibilities: ["operations"],
    overlapApproved: false
  };
}

function reviewInstructions() {
  const baseUrl = process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.WEB_PORT ?? "3000"}`;
  console.log("Synthetic P1-GAP-03 weekly workforce fixture is ready and unchanged on safe reruns.");
  for (const account of accounts) console.log(`${account.role}: ${account.email}`);
  console.log("Locations: GAP03 Harbor Station and GAP03 Central Station; review week: 2026-10-05.");
  console.log(`Start the app with: corepack pnpm dev`);
  console.log(`Open ${baseUrl}/sign-in and request a one-time code for one of the addresses above.`);
  console.log(`Read the development-only code with: Invoke-RestMethod -Headers @{ Authorization = 'Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}' } '${baseUrl}/api/test/otp?email=gap03-owner%40example.invalid'`);
  console.log(`After sign-in open ${baseUrl}/workforce?location=${ids.locationA}&workforce_week=2026-10-05`);
}

try {
  if (await count("SELECT count(*)::int AS count FROM bm.tenants WHERE id=$1", [ids.tenant]) > 0) {
    const assignments = await count("SELECT count(*)::int AS count FROM bm.shift_assignments WHERE tenant_id=$1", [ids.tenant]);
    if (assignments < 35) throw new Error("A partial GAP03 fixture exists. Use a fresh development database rather than layering duplicate synthetic facts.");
    reviewInstructions();
    process.exitCode = 0;
  } else {
    await createTenantFoundation(runtime, {
      tenantId: ids.tenant, legalEntityId: ids.entity, locationId: ids.locationA,
      tenantName: "Synthetic GAP03 Weekly Review", legalEntityName: "Synthetic GAP03 Entity",
      locationName: "GAP03 Harbor Station", locationType: "gas_station",
      timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    });
    await withTenantTransaction(runtime, ids.tenant, (client) => client.query(
      `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
       VALUES($1,$2,$3,'GAP03 Central Station','gas_station','America/New_York','USD',2,'22:00','04:00')`,
      [ids.tenant, ids.locationB, ids.entity]
    ));
    for (const account of accounts) {
      await provisionIdentity(runtime, { id: account.id, email: account.email, name: account.name, emailVerified: true });
    }
    const member = {};
    member[ids.owner] = await provisionTenantPrimaryOwner(runtime, ids.tenant, ids.owner);
    for (const account of accounts.slice(1)) {
      member[account.id] = await addTenantMembership(runtime, {
        tenantId: ids.tenant, actorUserId: ids.owner, subjectUserId: account.id,
        role: account.role, idempotencyKey: `gap03-member-${account.id}`
      });
    }
    for (const locationId of [ids.locationA, ids.locationB]) {
      for (const account of accounts.slice(1)) {
        await assignLocation(runtime, {
          tenantId: ids.tenant, actorUserId: ids.owner, membershipId: member[account.id], locationId,
          role: account.role === "manager" ? "manager" : "employee", activeFrom: "2020-01-01",
          idempotencyKey: `gap03-location-${locationId}-${account.id}`
        });
      }
      for (const [feature, actions, fields] of [
        ["operations", ["view", "create", "edit", "cancel", "approve"], ["operations.*", "payroll"]],
        ["schedules", ["view"], ["schedule"]]
      ]) {
        await delegatePermission(runtime, {
          tenantId: ids.tenant, actorUserId: ids.owner, subjectMembershipId: member[ids.manager],
          grant: { locationId, feature, actions, fields, canDelegate: false },
          idempotencyKey: `gap03-manager-${locationId}-${feature}`
        });
      }
    }
    const ownerSession = await session(ids.owner);
    const employeeASession = await session(ids.employeeA);
    const employeeBSession = await session(ids.employeeB);
    const employeeAAtA = await employeeLocation(member[ids.employeeA], ids.locationA);
    const employeeBAtA = await employeeLocation(member[ids.employeeB], ids.locationA);
    const employeeBAtB = await employeeLocation(member[ids.employeeB], ids.locationB);
    const assignmentsA = [];
    for (let day = 5; day <= 11; day += 1) {
      assignmentsA.push(assignment(employeeAAtA, day, "06:00:00", "18:00:00", "10:00:00", "22:00:00"));
      assignmentsA.push(assignment(employeeBAtA, day, "00:00:00", "06:00:00", "04:00:00", "10:00:00"));
      assignmentsA.push(assignment(employeeBAtA, day, "06:00:00", "12:00:00", "10:00:00", "16:00:00"));
      assignmentsA.push(assignment(employeeBAtA, day, "12:00:00", "18:00:00", "16:00:00", "22:00:00"));
    }
    const draftA = await createScheduleVersion(runtime, { sessionId: ownerSession, locationId: ids.locationA, label: "GAP03 paging week", idempotencyKey: "gap03-schedule-a" });
    const publishedA = await publishScheduleVersion(runtime, {
      sessionId: ownerSession, scheduleVersionId: draftA.scheduleVersionId, expectedScheduleVersion: draftA.version,
      assignments: assignmentsA, idempotencyKey: "gap03-publish-a"
    });
    const assignmentsB = [];
    for (let day = 5; day <= 11; day += 1) assignmentsB.push(assignment(employeeBAtB, day, "06:00:00", "18:00:00", "10:00:00", "22:00:00"));
    const draftB = await createScheduleVersion(runtime, { sessionId: ownerSession, locationId: ids.locationB, label: "GAP03 second location", idempotencyKey: "gap03-schedule-b" });
    await publishScheduleVersion(runtime, {
      sessionId: ownerSession, scheduleVersionId: draftB.scheduleVersionId, expectedScheduleVersion: draftB.version,
      assignments: assignmentsB, idempotencyKey: "gap03-publish-b"
    });
    const canonicalAssignmentId = publishedA.assignmentIds[4];
    const log = await createTimeLog(runtime, {
      sessionId: ownerSession, locationId: ids.locationA, employeeLocationId: employeeAAtA,
      shiftAssignmentId: canonicalAssignmentId, startsAt: "2026-10-06T10:15:00Z", endsAt: "2026-10-06T21:30:00Z",
      breaks: [{ startsAt: "2026-10-06T16:00:00Z", endsAt: "2026-10-06T16:15:00Z" }],
      notes: "GAP03 canonical record retained for comparison", idempotencyKey: "gap03-canonical-log"
    });
    const revisionId = randomUUID();
    await inspector.query(
      `WITH prior AS (SELECT * FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2 AND version=1)
       INSERT INTO bm.time_log_revisions
       (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,
        actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,
        business_day_id,monday_week,shift_assignment_id,planned_start,planned_end,worked_seconds,
        worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
       SELECT tenant_id,$3,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,2,
        actor_user_id,actor_kind,support_grant_id,saved_at+interval '1 microsecond',starts_at,'2026-10-06T22:30:00Z',
        source_utc_offset_minutes,business_day_id,monday_week,shift_assignment_id,planned_start,planned_end,
        43200,720,0,ARRAY['late','extra']::text[],notes,'corrected','active',gen_random_uuid() FROM prior`,
      [ids.tenant, log.id, revisionId]
    );
    await inspector.query(
      "INSERT INTO bm.time_log_breaks(tenant_id,time_log_revision_id,ordinal,starts_at,ends_at) VALUES($1,$2,1,'2026-10-06T16:00:00Z','2026-10-06T16:15:00Z')",
      [ids.tenant, revisionId]
    );
    await inspector.query("UPDATE bm.time_logs SET current_revision_id=$3,current_version=2 WHERE tenant_id=$1 AND id=$2", [ids.tenant, log.id, revisionId]);
    const requests = [];
    for (const [index, interval] of [
      [0, ["2026-10-08T12:00:00Z", "2026-10-08T13:00:00Z"]],
      [1, ["2026-10-08T13:00:00Z", "2026-10-08T14:00:00Z"]],
      [2, ["2026-10-08T14:00:00Z", "2026-10-08T15:00:00Z"]],
      [3, ["2026-10-08T15:00:00Z", "2026-10-08T16:00:00Z"]]
    ]) {
      requests.push(await submitUnscheduledWork(runtime, {
        sessionId: index % 2 === 0 ? employeeASession : employeeBSession,
        employeeLocationId: index % 2 === 0 ? employeeAAtA : employeeBAtA,
        startsAt: interval[0], endsAt: interval[1], breaks: [],
        reason: `GAP03 synthetic request state ${index}`, idempotencyKey: `gap03-request-${index}`
      }));
    }
    await reviewUnscheduledWork(runtime, { sessionId: ownerSession, exceptionId: requests[0].id, expectedVersion: requests[0].version, decision: "approve", notes: "GAP03 approved", idempotencyKey: "gap03-approve" });
    await reviewUnscheduledWork(runtime, { sessionId: ownerSession, exceptionId: requests[1].id, expectedVersion: requests[1].version, decision: "reject", notes: "GAP03 rejected", idempotencyKey: "gap03-reject" });
    await cancelOwnUnscheduledWork(runtime, { sessionId: employeeBSession, exceptionId: requests[3].id, expectedVersion: requests[3].version, notes: "GAP03 cancelled", idempotencyKey: "gap03-cancel" });
    reviewInstructions();
  }
} finally {
  await Promise.all([runtime.end(), inspector.end()]);
}
