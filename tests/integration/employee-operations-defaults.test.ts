import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  changeLocationAssignment,
  createDatabasePool,
  createLocation,
  createTenantFoundation,
  discoverLocationOptions,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  resolvePolicyContext,
  resolveSchedulingEmployeeLocations
} from "../../packages/database/src/index.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!runtimeUrl || !migrationUrl) throw new Error("Employee Operations default tests require test database URLs.");

const runtime = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);
let tenantId: string;
let locationA: string;
let locationB: string;
let ownerId: string;
let ownerSession: string;
let employeeId: string;
let employeeMembershipId: string;
let employeeAssignmentId: string;

async function session(userId: string) {
  const id = randomUUID();
  await inspector.query(
    `INSERT INTO bm_auth.sessions
      (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function member(name: string) {
  const userId = await provisionIdentity(runtime, {
    email: `employee-default-${randomUUID()}@example.test`, name, emailVerified: true
  });
  const membershipId = await addTenantMembership(runtime, {
    tenantId, actorUserId: ownerId, subjectUserId: userId,
    role: "employee", idempotencyKey: randomUUID()
  });
  return { userId, membershipId };
}

beforeAll(async () => {
  tenantId = randomUUID();
  locationA = randomUUID();
  const legalEntityId = randomUUID();
  await createTenantFoundation(runtime, {
    tenantId, legalEntityId, locationId: locationA,
    tenantName: "Employee Operations defaults tenant", legalEntityName: "Employee defaults entity",
    locationName: "Employee defaults location A", locationType: "gas_station", timezone: "UTC",
    currency: "USD", currencyPrecision: 2, pncWindowCutoff: "22:00:00", businessDayCutoff: "00:00:00"
  });
  ownerId = await provisionIdentity(runtime, {
    email: `employee-default-owner-${randomUUID()}@example.test`, name: "Employee defaults owner", emailVerified: true
  });
  await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
  ownerSession = await session(ownerId);
  locationB = (await createLocation(runtime, {
    sessionId: ownerSession, legalEntityId, name: "Employee defaults location B", type: "gas_station",
    timezone: "UTC", businessDayCutoff: "00:00", currency: "USD",
    pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" },
    idempotencyKey: randomUUID()
  })).id;
  const employee = await member("Default employee");
  employeeId = employee.userId;
  employeeMembershipId = employee.membershipId;
  employeeAssignmentId = await assignLocation(runtime, {
    tenantId, actorUserId: ownerId, membershipId: employeeMembershipId, locationId: locationA,
    role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
  });
});

afterAll(async () => {
  await Promise.all([runtime.end(), inspector.end()]);
});

describe("employee Operations assignment defaults", () => {
  it("creates one coherent exact-location default and fences it immediately by assignment state", async () => {
    const grants = await inspector.query<{ feature: string; actions: string[]; fields: string[]; revoked_at: Date | null }>(
      `SELECT feature,actions,fields,revoked_at FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND assignment_default
        ORDER BY feature`,
      [tenantId, employeeMembershipId, locationA]
    );
    expect(grants.rows).toEqual([
      { feature: "operations", actions: ["view", "create", "edit", "cancel"], fields: ["operations.*"], revoked_at: null },
      { feature: "schedules", actions: ["view", "create", "edit", "cancel"], fields: ["operations.*"], revoked_at: null }
    ]);
    expect((await resolvePolicyContext(runtime, employeeId, { selectedTenantId: tenantId })).grants)
      .toContainEqual(expect.objectContaining({
        locationId: locationA, feature: "operations", actions: ["view", "create", "edit", "cancel"]
      }));

    await changeLocationAssignment(runtime, {
      tenantId, actorUserId: ownerId, assignmentId: employeeAssignmentId,
      role: "employee", status: "inactive", activeFrom: "2020-01-01",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    expect((await resolvePolicyContext(runtime, employeeId, { selectedTenantId: tenantId })).grants
      .some((grant) => grant.locationId === locationA && grant.feature === "operations")).toBe(false);
    const preserved = await inspector.query<{ active: number }>(
      `SELECT count(*)::int AS active FROM bm.permission_grants
        WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3
          AND assignment_default AND revoked_at IS NULL`,
      [tenantId, employeeMembershipId, locationA]
    );
    expect(preserved.rows[0]?.active).toBe(2);
  });
});

describe("schedule person discovery and dated assignment resolution", () => {
  it("uses membership identity once and resolves the exact eligible assignment for each date and location", async () => {
    const first = await member("Same Name");
    const second = await member("Same Name");
    const inactive = await member("Same Name");
    const dates = (await inspector.query<{
      today: string; expired_from: string; expired_until: string;
      current_until: string; future_from: string; future_date: string;
    }>(`SELECT current_date::text AS today,
               (current_date-30)::text AS expired_from,(current_date-1)::text AS expired_until,
               (current_date+6)::text AS current_until,(current_date+7)::text AS future_from,
               (current_date+8)::text AS future_date`)).rows[0];
    if (dates === undefined) throw new Error("Schedule test dates were not returned.");
    const historicalId = randomUUID();
    const expiredId = randomUUID();
    const currentId = randomUUID();
    const futureId = randomUUID();
    const otherLocationId = randomUUID();
    const secondId = randomUUID();
    const inactiveId = randomUUID();
    await inspector.query(
      `INSERT INTO bm.employee_location_assignments
        (tenant_id,id,employee_membership_id,location_id,status,active_from,active_until,location_role)
       VALUES
        ($1,$2,$3,$4,'inactive',$5::date-interval '60 days',$5::date-interval '50 days','employee'),
        ($1,$6,$3,$4,'active',$7,$8,'employee'),
        ($1,$9,$3,$4,'active',$5,$10,'employee'),
        ($1,$11,$3,$4,'active',$12,NULL,'employee'),
        ($1,$13,$3,$14,'active',$5,NULL,'employee'),
        ($1,$15,$16,$4,'active',$5,NULL,'employee'),
        ($1,$17,$18,$4,'active',$5,NULL,'employee')`,
      [tenantId, historicalId, first.membershipId, locationA, dates.today,
        expiredId, dates.expired_from, dates.expired_until, currentId, dates.current_until,
        futureId, dates.future_from, otherLocationId, locationB, secondId, second.membershipId,
        inactiveId, inactive.membershipId]
    );
    await inspector.query(
      "UPDATE bm.tenant_memberships SET status='suspended' WHERE tenant_id=$1 AND id=$2",
      [tenantId, inactive.membershipId]
    );

    const discovery = await discoverLocationOptions(runtime, {
      sessionId: ownerSession, locationId: locationA, kind: "schedule_person", query: "Same Name", limit: 50
    });
    const items = discovery?.items ?? [];
    expect(items.map((item) => item.membership_id)).toEqual(expect.arrayContaining([
      first.membershipId, second.membershipId
    ]));
    expect(items.map((item) => item.membership_id)).not.toContain(inactive.membershipId);
    expect(items.filter((item) => item.membership_id === first.membershipId)).toHaveLength(1);
    expect(new Set(items.map((item) => item.membership_id)).size).toBe(items.length);
    expect(items.every((item) => item.id === item.membership_id)).toBe(true);

    const resolved = await resolveSchedulingEmployeeLocations(runtime, {
      sessionId: ownerSession, locationId: locationA, subjects: [
        { subjectMembershipId: first.membershipId, localDate: dates.today },
        { subjectMembershipId: first.membershipId, localDate: dates.future_date },
        { subjectMembershipId: second.membershipId, localDate: dates.today }
      ]
    });
    expect(resolved).toEqual([
      { subjectMembershipId: first.membershipId, localDate: dates.today, employeeLocationId: currentId },
      { subjectMembershipId: first.membershipId, localDate: dates.future_date, employeeLocationId: futureId },
      { subjectMembershipId: second.membershipId, localDate: dates.today, employeeLocationId: secondId }
    ]);
    await expect(resolveSchedulingEmployeeLocations(runtime, {
      sessionId: ownerSession, locationId: locationB,
      subjects: [{ subjectMembershipId: first.membershipId, localDate: dates.today }]
    })).resolves.toEqual([
      { subjectMembershipId: first.membershipId, localDate: dates.today, employeeLocationId: otherLocationId }
    ]);
  });
});
