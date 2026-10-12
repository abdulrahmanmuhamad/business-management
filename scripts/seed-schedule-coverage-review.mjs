import { randomUUID } from "node:crypto";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  revokeTemporaryCoverageGrantForSubject,
  withTenantTransaction
} from "../packages/database/dist/index.js";
import { loadEnvironment, requireLocalInfrastructure } from "./environment.mjs";

loadEnvironment();
requireLocalInfrastructure(process.env);
if (process.env.BM_ENV !== "development") throw new Error("The schedule coverage review fixture is development-only.");
if (!process.env.DATABASE_URL || !process.env.MIGRATION_DATABASE_URL) throw new Error("Local database URLs are required.");

const ids = {
  tenant: "00000000-0000-4000-8000-000000000950",
  entity: "00000000-0000-4000-8000-000000000951",
  locationA: "00000000-0000-4000-8000-000000000952",
  locationB: "00000000-0000-4000-8000-000000000953",
  owner: "00000000-0000-4000-8000-000000000960",
  manager: "00000000-0000-4000-8000-000000000961",
  employeeA: "00000000-0000-4000-8000-000000000962",
  employeeB: "00000000-0000-4000-8000-000000000963"
};
const accounts = [
  { id: ids.owner, email: "gap02-owner@example.invalid", name: "GAP02 Review Owner", role: "primary_owner" },
  { id: ids.manager, email: "gap02-manager@example.invalid", name: "GAP02 Delegated Manager", role: "manager" },
  { id: ids.employeeA, email: "gap02-employee-a@example.invalid", name: "GAP02 Employee A", role: "employee" },
  { id: ids.employeeB, email: "gap02-employee-b@example.invalid", name: "GAP02 Employee B", role: "employee" }
];
const runtime = createDatabasePool(process.env.DATABASE_URL);
const inspector = createDatabasePool(process.env.MIGRATION_DATABASE_URL);

async function count(sql, parameters) {
  return Number((await inspector.query(sql, parameters)).rows[0]?.count ?? 0);
}
async function membership(userId) {
  return (await inspector.query("SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2", [ids.tenant, userId])).rows[0]?.id;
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
    `INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES($1,$2,$3,statement_timestamp()+interval '2 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", ""), ids.tenant]
  );
  return id;
}

try {
  if (await count("SELECT count(*)::int AS count FROM bm.tenants WHERE id=$1", [ids.tenant]) === 0) {
    await createTenantFoundation(runtime, {
      tenantId: ids.tenant, tenantName: "Synthetic GAP02 Review", legalEntityId: ids.entity,
      legalEntityName: "Synthetic GAP02 Entity", locationId: ids.locationA,
      locationName: "GAP02 Harbor Station", locationType: "gas_station",
      timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    });
    await withTenantTransaction(runtime, ids.tenant, (client) => client.query(
      `INSERT INTO bm.locations
       (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,currency_precision,pnc_window_cutoff,business_day_cutoff)
       VALUES($1,$2,$3,'GAP02 Riverside Station','gas_station','America/New_York','USD',2,'22:00','04:00')`,
      [ids.tenant, ids.locationB, ids.entity]
    ));
  }
  for (const account of accounts) {
    if (await count("SELECT count(*)::int AS count FROM bm_auth.users WHERE id=$1", [account.id]) === 0) {
      await provisionIdentity(runtime, { id: account.id, email: account.email, name: account.name, emailVerified: true });
    }
  }
  let ownerMembership = await membership(ids.owner);
  if (!ownerMembership) ownerMembership = await provisionTenantPrimaryOwner(runtime, ids.tenant, ids.owner);
  const member = {};
  for (const account of accounts.slice(1)) {
    let id = await membership(account.id);
    if (!id) id = await addTenantMembership(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, subjectUserId: account.id,
      role: account.role, idempotencyKey: `gap02-member-${account.role}-${account.id}`
    });
    member[account.id] = id;
  }
  for (const [userId, role] of [[ids.manager, "manager"], [ids.employeeA, "employee"], [ids.employeeB, "employee"]]) {
    if (!await employeeLocation(member[userId], ids.locationA)) await assignLocation(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, membershipId: member[userId], locationId: ids.locationA,
      role, activeFrom: "2020-01-01", idempotencyKey: `gap02-location-a-${userId}`
    });
  }
  if (!await employeeLocation(member[ids.employeeB], ids.locationB)) await assignLocation(runtime, {
    tenantId: ids.tenant, actorUserId: ids.owner, membershipId: member[ids.employeeB], locationId: ids.locationB,
    role: "employee", activeFrom: "2020-01-01", idempotencyKey: `gap02-location-b-${ids.employeeB}`
  });
  if (await count("SELECT count(*)::int AS count FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND feature='schedules' AND location_id=$3 AND revoked_at IS NULL", [ids.tenant, member[ids.manager], ids.locationA]) === 0) {
    await delegatePermission(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, subjectMembershipId: member[ids.manager],
      grant: { locationId: ids.locationA, feature: "schedules", actions: ["view", "create", "edit", "cancel", "approve"], fields: ["schedule", "operations.*"], canDelegate: true },
      idempotencyKey: "gap02-manager-schedule-delegation"
    });
  }
  const ownerSession = await session(ids.owner);
  const currentSchedule = await inspector.query("SELECT id FROM bm.schedule_versions WHERE tenant_id=$1 AND location_id=$2 AND status='published'", [ids.tenant, ids.locationA]);
  if (currentSchedule.rowCount === 0) {
    const draft = await createScheduleVersion(runtime, {
      sessionId: ownerSession, locationId: ids.locationA, label: "GAP02 overnight review", idempotencyKey: "gap02-overnight-draft"
    });
    await publishScheduleVersion(runtime, {
      sessionId: ownerSession, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
      assignments: [{
        employeeLocationId: await employeeLocation(member[ids.employeeA], ids.locationA),
        localDate: "2026-10-12", localStartAt: "2026-10-12T22:00:00", localEndAt: "2026-10-13T06:00:00",
        resolvedStartAt: "2026-10-13T02:00:00Z", resolvedEndAt: "2026-10-13T10:00:00Z",
        startUtcOffsetSeconds: -14400, endUtcOffsetSeconds: -14400,
        responsibilities: ["operations"], overlapApproved: false
      }], idempotencyKey: "gap02-overnight-publish"
    });
  }
  const coverageFixtures = [
    { marker: "active", startsAt: "2026-10-10T12:00:00Z", endsAt: "2026-10-15T12:00:00Z", actions: ["view", "create"] },
    { marker: "scheduled", startsAt: "2026-10-20T12:00:00Z", endsAt: "2026-10-22T12:00:00Z", actions: ["view"] },
    { marker: "expired", startsAt: "2026-10-01T12:00:00Z", endsAt: "2026-10-02T12:00:00Z", actions: ["view"] },
    { marker: "revoked", startsAt: "2026-10-05T12:00:00Z", endsAt: "2026-10-06T12:00:00Z", actions: ["view"] }
  ];
  for (const item of coverageFixtures) {
    const reason = `GAP02 synthetic ${item.marker} coverage`;
    const existing = await inspector.query("SELECT id,version,status FROM bm.temporary_coverage_grants WHERE tenant_id=$1 AND reason=$2", [ids.tenant, reason]);
    let grant = existing.rows[0];
    if (!grant) grant = await createTemporaryCoverageGrantForSubject(runtime, {
      sessionId: ownerSession, locationId: ids.locationA, subjectMembershipId: member[ids.employeeB],
      startsAt: item.startsAt, endsAt: item.endsAt, actions: item.actions, fields: ["operations.*"],
      reason, idempotencyKey: `gap02-coverage-${item.marker}`
    });
    if (item.marker === "revoked" && grant.status === "active") await revokeTemporaryCoverageGrantForSubject(runtime, {
      sessionId: ownerSession, locationId: ids.locationA,
      temporaryCoverageGrantId: grant.temporaryCoverageGrantId ?? grant.id,
      expectedVersion: grant.version, reason: "GAP02 synthetic review revocation",
      idempotencyKey: "gap02-coverage-revoked-command"
    });
  }
  console.log("Synthetic P1-GAP-02 review fixture is ready.");
  for (const account of accounts) console.log(`${account.role}: ${account.email}`);
  console.log("Location: GAP02 Harbor Station; published overnight shift: 2026-10-12 22:00 through 2026-10-13 06:00 America/New_York.");
} finally {
  await Promise.all([runtime.end(), inspector.end()]);
}
