import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  changeLocationAssignment,
  createDatabasePool,
  createLocationShiftTemplate,
  createLocation,
  createScheduleDraftIntent,
  createTenantFoundation,
  delegatePermission,
  getScheduleDraftIntent,
  listLocationShiftTemplates,
  projectLocationAccessSetup,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  readAuthorizedLocationAbout,
  revokePermission
} from "../../packages/database/src/index.js";

if (existsSync(".env")) process.loadEnvFile(".env");
const runtimeUrl = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (!runtimeUrl || !migrationUrl) throw new Error("Operations administration UX tests require test database URLs.");

const runtime = createDatabasePool(runtimeUrl);
const inspector = createDatabasePool(migrationUrl);
let tenantId: string;
let locationId: string;
let secondLocationId: string;
let ownerId: string;
let ownerSession: string;
let managerId: string;
let managerMembershipId: string;
let managerSession: string;
let employeeMembershipId: string;
let employeeAssignmentId: string;
let employeeSession: string;
let secondEmployeeMembershipId: string;

async function session(userId: string, selectedTenantId: string) {
  const id = randomUUID();
  await inspector.query(
    `INSERT INTO bm_auth.sessions
      (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
     VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`,
    [id, userId, randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""), selectedTenantId]
  );
  return id;
}

beforeAll(async () => {
  tenantId = randomUUID();
  locationId = randomUUID();
  const legalEntityId = randomUUID();
  await createTenantFoundation(runtime, {
    tenantId,
    legalEntityId,
    locationId,
    tenantName: "Operations administration UX tenant",
    legalEntityName: "Operations administration UX entity",
    locationName: "Eastern operations store",
    locationType: "gas_station",
    timezone: "America/New_York",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  ownerId = await provisionIdentity(runtime, {
    email: `operations-owner-${randomUUID()}@example.test`, name: "Operations owner", emailVerified: true
  });
  await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
  ownerSession = await session(ownerId, tenantId);

  const location = await createLocation(runtime, {
    sessionId: ownerSession,
    legalEntityId,
    name: "Second operations store",
    type: "gas_station",
    timezone: "America/New_York",
    businessDayCutoff: "04:00",
    currency: "USD",
    pncReportingPolicy: { cutoffLocalTime: "22:00", toleranceMinorUnits: "0", effectiveFrom: "2026-01-01" },
    idempotencyKey: randomUUID()
  });
  secondLocationId = location.id;

  managerId = await provisionIdentity(runtime, {
    email: `operations-manager-${randomUUID()}@example.test`, name: "Operations manager", emailVerified: true
  });
  managerMembershipId = await addTenantMembership(runtime, {
    tenantId, actorUserId: ownerId, subjectUserId: managerId, role: "manager", idempotencyKey: randomUUID()
  });
  await assignLocation(runtime, {
    tenantId, actorUserId: ownerId, membershipId: managerMembershipId, locationId,
    role: "manager", activeFrom: "2026-01-01", idempotencyKey: randomUUID()
  });
  managerSession = await session(managerId, tenantId);

  const employeeId = await provisionIdentity(runtime, {
    email: `operations-employee-${randomUUID()}@example.test`, name: "Operations employee", emailVerified: true
  });
  employeeMembershipId = await addTenantMembership(runtime, {
    tenantId, actorUserId: ownerId, subjectUserId: employeeId, role: "employee", idempotencyKey: randomUUID()
  });
  employeeAssignmentId = await assignLocation(runtime, {
    tenantId, actorUserId: ownerId, membershipId: employeeMembershipId, locationId,
    role: "employee", activeFrom: "2026-01-01", idempotencyKey: randomUUID()
  });
  employeeSession = await session(employeeId, tenantId);

  const secondEmployeeId = await provisionIdentity(runtime, {
    email: `operations-second-employee-${randomUUID()}@example.test`, name: "Second operations employee",
    emailVerified: true
  });
  secondEmployeeMembershipId = await addTenantMembership(runtime, {
    tenantId, actorUserId: ownerId, subjectUserId: secondEmployeeId,
    role: "employee", idempotencyKey: randomUUID()
  });
  await assignLocation(runtime, {
    tenantId, actorUserId: ownerId, membershipId: secondEmployeeMembershipId, locationId,
    role: "employee", activeFrom: "2026-01-01", idempotencyKey: randomUUID()
  });
});

afterAll(async () => {
  await Promise.all([runtime.end(), inspector.end()]);
});

describe("V1 Operations administration authority", () => {
  it("enables only a coherently authorized manager and removes access immediately after revocation", async () => {
    await expect(projectLocationAccessSetup(runtime, { sessionId: managerSession, locationId }))
      .rejects.toThrow(/not authorized/u);
    await expect(changeLocationAssignment(runtime, {
      tenantId, actorUserId: managerId, assignmentId: employeeAssignmentId,
      role: "employee", status: "active", activeFrom: "2026-01-01", activeUntil: "2027-12-31",
      expectedVersion: 1, idempotencyKey: randomUUID()
    })).rejects.toThrow(/setup authority is not active/u);

    const operationsGrantId = await delegatePermission(runtime, {
      tenantId, actorUserId: ownerId, subjectMembershipId: managerMembershipId,
      grant: {
        locationId, feature: "operations", actions: ["view", "create", "edit"],
        fields: ["operations.*"], canDelegate: true
      },
      idempotencyKey: randomUUID()
    });
    const scheduleGrantId = await delegatePermission(runtime, {
      tenantId, actorUserId: ownerId, subjectMembershipId: managerMembershipId,
      grant: {
        locationId, feature: "schedules", actions: ["view", "create", "edit", "cancel", "approve"],
        fields: ["schedule", "operations.*"], canDelegate: true
      },
      idempotencyKey: randomUUID()
    });

    const projection = await projectLocationAccessSetup(runtime, { sessionId: managerSession, locationId });
    expect(projection).not.toBeNull();
    expect(projection?.can_manage_assignments).toBe(true);
    expect(projection?.assignments.every((item) => item.location_id === locationId)).toBe(true);
    expect(projection?.grants.every((item) => item.location_id === locationId)).toBe(true);
    await expect(projectLocationAccessSetup(runtime, { sessionId: managerSession, locationId: secondLocationId }))
      .rejects.toThrow(/not authorized/u);

    const template = await createLocationShiftTemplate(runtime, {
      sessionId: managerSession, locationId, name: "Persistent overnight",
      localStartTime: "18:00", localEndTime: "06:00", endDayOffset: 1,
      graceBeforeMinutes: 15, graceAfterMinutes: 30, idempotencyKey: randomUUID()
    });
    const templates = await listLocationShiftTemplates(runtime, { sessionId: managerSession, locationId });
    expect(templates).toContainEqual(expect.objectContaining({
      locationShiftTemplateId: template.locationShiftTemplateId,
      name: "Persistent overnight",
      graceBeforeSeconds: 900,
      graceAfterSeconds: 1800
    }));
    await expect(listLocationShiftTemplates(runtime, { sessionId: managerSession, locationId: secondLocationId }))
      .resolves.toBeNull();

    const secondTemplate = await createLocationShiftTemplate(runtime, {
      sessionId: managerSession, locationId, name: "Persistent day shift",
      localStartTime: "08:00", localEndTime: "16:00", endDayOffset: 0,
      graceBeforeMinutes: 10, graceAfterMinutes: 20, idempotencyKey: randomUUID()
    });
    const batchDraft = await createScheduleDraftIntent(runtime, {
      sessionId: managerSession, locationId, fromDate: "2026-10-05", throughDate: "2026-10-11",
      timezone: "America/New_York", assignments: [{
        subjectMembershipId: employeeMembershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [1, 2, 3, 4, 5, 6, 7]
      }, {
        subjectMembershipId: secondEmployeeMembershipId,
        locationShiftTemplateId: secondTemplate.locationShiftTemplateId,
        weekdays: [1, 3, 5]
      }], idempotencyKey: randomUUID()
    });
    const persistedDraft = await getScheduleDraftIntent(runtime, {
      sessionId: managerSession, scheduleVersionId: batchDraft.scheduleVersionId
    });
    expect(persistedDraft?.assignmentIntents).toEqual(expect.arrayContaining([
      expect.objectContaining({ subjectMembershipId: employeeMembershipId, weekdays: [1, 2, 3, 4, 5, 6, 7] }),
      expect.objectContaining({ subjectMembershipId: secondEmployeeMembershipId, weekdays: [1, 3, 5] })
    ]));
    await expect(createScheduleDraftIntent(runtime, {
      sessionId: employeeSession, locationId, fromDate: "2026-10-05", throughDate: "2026-10-11",
      timezone: "America/New_York", assignments: [{
        subjectMembershipId: employeeMembershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [1]
      }], idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    await expect(createScheduleDraftIntent(runtime, {
      sessionId: managerSession, locationId: secondLocationId,
      fromDate: "2026-10-05", throughDate: "2026-10-11", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employeeMembershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [1]
      }], idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });

    const changed = await changeLocationAssignment(runtime, {
      tenantId, actorUserId: managerId, assignmentId: employeeAssignmentId,
      role: "employee", status: "active", activeFrom: "2026-01-01", activeUntil: "2027-12-31",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    expect(changed.version).toBe(2);

    const operationsVersion = await inspector.query<{ version: number }>(
      "SELECT version FROM bm.permission_grants WHERE tenant_id=$1 AND id=$2",
      [tenantId, operationsGrantId]
    );
    await revokePermission(runtime, {
      tenantId, actorUserId: ownerId, grantId: operationsGrantId,
      expectedVersion: operationsVersion.rows[0]?.version ?? 1, idempotencyKey: randomUUID()
    });
    await expect(projectLocationAccessSetup(runtime, { sessionId: managerSession, locationId }))
      .rejects.toThrow(/not authorized/u);
    await expect(changeLocationAssignment(runtime, {
      tenantId, actorUserId: managerId, assignmentId: employeeAssignmentId,
      role: "employee", status: "active", activeFrom: "2026-01-01",
      expectedVersion: 2, idempotencyKey: randomUUID()
    })).rejects.toThrow(/setup authority is not active/u);

    const scheduleVersion = await inspector.query<{ version: number }>(
      "SELECT version FROM bm.permission_grants WHERE tenant_id=$1 AND id=$2",
      [tenantId, scheduleGrantId]
    );
    await revokePermission(runtime, {
      tenantId, actorUserId: ownerId, grantId: scheduleGrantId,
      expectedVersion: scheduleVersion.rows[0]?.version ?? 1, idempotencyKey: randomUUID()
    });
    await expect(createLocationShiftTemplate(runtime, {
      sessionId: managerSession, locationId, name: "Denied after revocation",
      localStartTime: "09:00", localEndTime: "17:00", endDayOffset: 0,
      graceBeforeMinutes: 0, graceAfterMinutes: 0, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
  });

  it("projects the current location business date from timezone and cutoff policy", async () => {
    const about = await readAuthorizedLocationAbout(runtime, {
      tenantId, actorUserId: ownerId, locationId
    });
    const expected = await inspector.query<{ business_date: string }>(
      `SELECT to_char(
         CASE WHEN (statement_timestamp() AT TIME ZONE timezone)::time < business_day_cutoff
           THEN (statement_timestamp() AT TIME ZONE timezone)::date - 1
           ELSE (statement_timestamp() AT TIME ZONE timezone)::date END,
         'YYYY-MM-DD') AS business_date
       FROM bm.locations WHERE tenant_id=$1 AND id=$2`,
      [tenantId, locationId]
    );
    expect(about?.current_business_date).toBe(expected.rows[0]?.business_date);
  });
});
