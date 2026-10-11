import { randomUUID } from "node:crypto";
import {
  addTenantMembership,
  assignLocation,
  changeLocationAssignment,
  createDatabasePool,
  createPayout,
  createSafeDrop,
  createTenantFoundation,
  delegatePermission,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withTenantTransaction
} from "../packages/database/dist/index.js";
import { loadEnvironment, requireLocalInfrastructure } from "./environment.mjs";

loadEnvironment();
requireLocalInfrastructure(process.env);
if (process.env.BM_ENV !== "development") {
  throw new Error("The personal-entry review fixture is development-only.");
}
if (process.env.DATABASE_URL === undefined || process.env.MIGRATION_DATABASE_URL === undefined) {
  throw new Error("Local runtime and migration database URLs are required.");
}

const ids = {
  tenant: "00000000-0000-4000-8000-000000000900",
  legalEntity: "00000000-0000-4000-8000-000000000901",
  formerLocation: "00000000-0000-4000-8000-000000000902",
  currentLocation: "00000000-0000-4000-8000-000000000903",
  owner: "00000000-0000-4000-8000-000000000910",
  manager: "00000000-0000-4000-8000-000000000911",
  employee: "00000000-0000-4000-8000-000000000912"
};
const accounts = [
  { key: "owner", id: ids.owner, email: "review-owner@example.invalid", name: "Review Owner", role: "primary_owner" },
  { key: "manager", id: ids.manager, email: "review-manager@example.invalid", name: "Review Manager", role: "manager" },
  { key: "employee", id: ids.employee, email: "review-employee@example.invalid", name: "Review Employee", role: "employee" }
];
const runtime = createDatabasePool(process.env.DATABASE_URL);
const inspector = createDatabasePool(process.env.MIGRATION_DATABASE_URL);

async function exists(statement, parameters) {
  return Number((await inspector.query(statement, parameters)).rows[0]?.count ?? 0) > 0;
}
async function membership(userId) {
  return (await inspector.query(
    "SELECT id FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
    [ids.tenant, userId]
  )).rows[0]?.id;
}
async function assignment(membershipId, locationId) {
  return (await inspector.query(
    `SELECT id,version,status,active_from::text AS active_from,active_until::text AS active_until
       FROM bm.employee_location_assignments
      WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3`,
    [ids.tenant, membershipId, locationId]
  )).rows[0];
}
async function createSession(userId) {
  const sessionId = randomUUID();
  await runtime.query(
    `INSERT INTO bm_auth.sessions
       (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES($1,$2,$3,statement_timestamp()+interval '1 hour','passkey',statement_timestamp(),$4)`,
    [sessionId, userId, randomUUID().replaceAll("-", ""), ids.tenant]
  );
  return sessionId;
}
async function ensureIdentity(account) {
  if (await exists("SELECT count(*)::int AS count FROM bm_auth.users WHERE id=$1", [account.id])) return;
  await provisionIdentity(runtime, { id: account.id, email: account.email, name: account.name, emailVerified: true });
}

try {
  if (!await exists("SELECT count(*)::int AS count FROM bm.tenants WHERE id=$1", [ids.tenant])) {
    await createTenantFoundation(runtime, {
      tenantId: ids.tenant, legalEntityId: ids.legalEntity, locationId: ids.formerLocation,
      tenantName: "Synthetic Personal Entries Review",
      legalEntityName: "Synthetic Review Entity",
      locationName: "Former Location A", locationType: "gas_station",
      timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    });
    await withTenantTransaction(runtime, ids.tenant, (client) => client.query(
      `INSERT INTO bm.locations
         (tenant_id,id,legal_entity_id,name,location_type,timezone,currency,
          currency_precision,pnc_window_cutoff,business_day_cutoff)
       VALUES($1,$2,$3,'Current Location B','gas_station','America/New_York','USD',2,'22:00','04:00')`,
      [ids.tenant, ids.currentLocation, ids.legalEntity]
    ));
  }
  for (const account of accounts) await ensureIdentity(account);
  let ownerMembershipId = await membership(ids.owner);
  if (ownerMembershipId === undefined) {
    ownerMembershipId = await provisionTenantPrimaryOwner(runtime, ids.tenant, ids.owner);
  }
  let managerMembershipId = await membership(ids.manager);
  if (managerMembershipId === undefined) {
    managerMembershipId = await addTenantMembership(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, subjectUserId: ids.manager,
      role: "manager", idempotencyKey: randomUUID()
    });
  }
  let employeeMembershipId = await membership(ids.employee);
  if (employeeMembershipId === undefined) {
    employeeMembershipId = await addTenantMembership(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, subjectUserId: ids.employee,
      role: "employee", idempotencyKey: randomUUID()
    });
  }

  let formerEmployeeAssignment = await assignment(employeeMembershipId, ids.formerLocation);
  if (formerEmployeeAssignment === undefined) {
    const assignmentId = await assignLocation(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, membershipId: employeeMembershipId,
      locationId: ids.formerLocation, role: "employee", activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    });
    formerEmployeeAssignment = { id: assignmentId, version: 1, status: "active", active_from: "2020-01-01", active_until: null };
  }
  const reviewRecordCount = Number((await inspector.query(
    `SELECT count(*)::int AS count FROM bm.operation_records
      WHERE tenant_id=$1 AND location_id=$2 AND original_author_id=$3`,
    [ids.tenant, ids.formerLocation, employeeMembershipId]
  )).rows[0]?.count ?? 0);
  if (reviewRecordCount === 0) {
    if (formerEmployeeAssignment.status !== "active") {
      const changed = await changeLocationAssignment(runtime, {
        tenantId: ids.tenant, actorUserId: ids.owner, assignmentId: formerEmployeeAssignment.id,
        role: "employee", status: "active", activeFrom: "2020-01-01",
        expectedVersion: formerEmployeeAssignment.version, idempotencyKey: randomUUID()
      });
      formerEmployeeAssignment = { ...formerEmployeeAssignment, status: "active", version: changed.version };
    }
    const employeeSession = await createSession(ids.employee);
    const occurredAt = new Date().toISOString();
    await createSafeDrop(runtime, {
      sessionId: employeeSession, locationId: ids.formerLocation, occurredAt, shiftAssignmentId: null,
      category: "Reg Safe", amount: { currency: "USD", minorUnits: "12500" },
      pncMachineId: null, evidenceIds: [], notes: "Synthetic My Entries review Safe Drop",
      idempotencyKey: randomUUID()
    });
    await createPayout(runtime, {
      sessionId: employeeSession, locationId: ids.formerLocation, occurredAt, shiftAssignmentId: null,
      method: "Cash", purpose: "Owner Expense", amount: { currency: "USD", minorUnits: "4250" },
      evidenceIds: [], notes: "Synthetic My Entries review payout", idempotencyKey: randomUUID()
    });
  }
  formerEmployeeAssignment = await assignment(employeeMembershipId, ids.formerLocation);
  if (formerEmployeeAssignment?.status === "active") {
    await changeLocationAssignment(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, assignmentId: formerEmployeeAssignment.id,
      role: "employee", status: "inactive", activeFrom: "2020-01-01",
      expectedVersion: formerEmployeeAssignment.version, idempotencyKey: randomUUID()
    });
  }
  if (await assignment(employeeMembershipId, ids.currentLocation) === undefined) {
    await assignLocation(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, membershipId: employeeMembershipId,
      locationId: ids.currentLocation, role: "employee", activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    });
  }
  if (await assignment(managerMembershipId, ids.formerLocation) === undefined) {
    await assignLocation(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, membershipId: managerMembershipId,
      locationId: ids.formerLocation, role: "manager", activeFrom: "2020-01-01",
      idempotencyKey: randomUUID()
    });
  }
  const managerGrants = (await inspector.query(
    `SELECT feature,actions,fields FROM bm.permission_grants
      WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND revoked_at IS NULL`,
    [ids.tenant, managerMembershipId, ids.formerLocation]
  )).rows;
  if (!managerGrants.some((grant) => grant.feature === "operations")) {
    await delegatePermission(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, subjectMembershipId: managerMembershipId,
      grant: { locationId: ids.formerLocation, feature: "operations", actions: ["view", "edit"],
        fields: ["operations.*"], canDelegate: false }, idempotencyKey: randomUUID()
    });
  }
  if (!managerGrants.some((grant) => grant.feature === "schedules")) {
    await delegatePermission(runtime, {
      tenantId: ids.tenant, actorUserId: ids.owner, subjectMembershipId: managerMembershipId,
      grant: { locationId: ids.formerLocation, feature: "schedules", actions: ["view"],
        fields: ["schedule"], canDelegate: false }, idempotencyKey: randomUUID()
    });
  }
  console.log("Synthetic Personal Entries review fixture is ready.");
  for (const account of accounts) console.log(`${account.role}: ${account.email}`);
  console.log("Former Location A is inactive for the employee; Current Location B remains live.");
} finally {
  await Promise.all([runtime.end(), inspector.end()]);
}
