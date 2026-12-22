import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  applyScheduleOverride,
  assignLocation,
  createDatabasePool,
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  createTenantFoundation,
  delegatePermission,
  getCurrentPublishedScheduleProjection,
  getScheduleAssignmentContext,
  getScheduleDraftIntent,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleDraftIntent,
  resolveSchedulingEmployeeLocations,
  revokePermission,
  revokeShiftAssignment,
  updateScheduleLocationSettings,
  withTenantTransaction,
  type CurrentPublishedScheduleProjection,
  type PublishedDraftAssignmentInput,
  type ScheduleAssignmentContext
} from "@bm/database";
import { withApplicationTransaction } from "../../packages/database/src/pool.js";
import {
  approveSupportGrant,
  requestSupportGrant,
  revokeSupportGrant
} from "../legacy-support-fixture.js";
import { restrictPartner } from "../support/restricted-partner.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testMigrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (testDatabaseUrl === undefined || testMigrationDatabaseUrl === undefined) {
  throw new Error("TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL are required.");
}
const pool = createDatabasePool(testDatabaseUrl);
const inspector = createDatabasePool(testMigrationDatabaseUrl);

interface Actor {
  readonly userId: string;
  readonly membershipId: string;
  readonly sessionId: string;
  readonly employeeLocationId?: string;
}

interface Fixture {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly locationA: string;
  readonly locationB: string;
  readonly owner: Actor;
}

async function session(userId: string, tenantId: string, supportGrantId?: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id, user_id, token, expires_at, auth_method, authenticated_at,
        selected_tenant_id, selected_support_grant_id)
     VALUES ($1, $2, $3, statement_timestamp() + interval '4 hours', 'passkey',
             statement_timestamp(), $4, $5)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId, supportGrantId ?? null]
  );
  return id;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true
  });
}

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationA = randomUUID();
  const locationB = randomUUID();
  await createTenantFoundation(pool, {
    tenantId, legalEntityId, locationId: locationA,
    tenantName: `Synthetic ${label} tenant`, legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} A`, locationType: "gas_station",
    timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
    pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
  });
  await withTenantTransaction(pool, tenantId, (client) => client.query(
    `INSERT INTO bm.locations
       (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
        currency_precision, pnc_window_cutoff, business_day_cutoff)
     VALUES ($1,$2,$3,$4,'restaurant','America/New_York','USD',2,'22:00','04:00')`,
    [tenantId, locationB, legalEntityId, `Synthetic ${label} B`]
  ));
  const ownerUserId = await identity(`${label}-owner`);
  const ownerMembershipId = await provisionTenantPrimaryOwner(pool, tenantId, ownerUserId);
  return {
    tenantId, legalEntityId, locationA, locationB,
    owner: {
      userId: ownerUserId, membershipId: ownerMembershipId,
      sessionId: await session(ownerUserId, tenantId)
    }
  };
}

async function actor(
  target: Fixture,
  role: "partner" | "manager" | "employee",
  label: string,
  locationId?: string,
  activeFrom = "2020-01-01",
  activeUntil?: string
): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectUserId: userId, role, idempotencyKey: randomUUID()
  });
  if (role === "partner") await restrictPartner(pool, { tenantId: target.tenantId, ownerUserId: target.owner.userId, membershipId });
  let employeeLocationId: string | undefined;
  if (locationId !== undefined) {
    employeeLocationId = await assignLocation(pool, {
      tenantId: target.tenantId, actorUserId: target.owner.userId,
      membershipId, locationId, role: role === "manager" ? "manager" : "employee",
      activeFrom, ...(activeUntil === undefined ? {} : { activeUntil }), idempotencyKey: randomUUID()
    });
  }
  return {
    userId, membershipId, sessionId: await session(userId, target.tenantId),
    ...(employeeLocationId === undefined ? {} : { employeeLocationId })
  };
}

async function grantSchedules(
  target: Fixture,
  subjectMembershipId: string,
  locationId: string | null,
  actions: readonly ("view" | "create" | "edit" | "cancel" | "approve" | "export" | "manage_settings")[] =
    ["view", "create", "edit", "cancel", "approve", "manage_settings"]
): Promise<string> {
  return delegatePermission(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectMembershipId,
    grant: { locationId, feature: "schedules", actions, fields: ["*"], canDelegate: false },
    idempotencyKey: randomUUID()
  });
}

function templateInput(target: Fixture, overrides: Record<string, unknown> = {}) {
  return {
    sessionId: target.owner.sessionId, locationId: target.locationA,
    name: "Opening shift", localStartTime: "06:00", localEndTime: "14:00",
    endDayOffset: 0 as const, graceBeforeMinutes: 17, graceAfterMinutes: 43,
    idempotencyKey: randomUUID(), ...overrides
  };
}

async function templateAndDraft(target: Fixture, employee: Actor) {
  const template = await createLocationShiftTemplate(pool, templateInput(target));
  const draft = await createScheduleDraftIntent(pool, {
    sessionId: target.owner.sessionId, locationId: target.locationA,
    fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
    assignments: [{
      subjectMembershipId: employee.membershipId,
      locationShiftTemplateId: template.locationShiftTemplateId,
      weekdays: [1, 3, 5]
    }], idempotencyKey: randomUUID()
  });
  return { template, draft };
}

function materialized(
  employee: Actor,
  locationShiftTemplateId: string,
  overrides: Partial<PublishedDraftAssignmentInput> = {}
): PublishedDraftAssignmentInput {
  if (employee.employeeLocationId === undefined) throw new Error("Employee location missing.");
  return {
    subjectMembershipId: employee.membershipId,
    employeeLocationId: employee.employeeLocationId,
    locationShiftTemplateId,
    localDate: "2026-09-14",
    localStartAt: "2026-09-14T06:00:00",
    localEndAt: "2026-09-14T14:00:00",
    resolvedStartAt: "2026-09-14T10:00:00Z",
    resolvedEndAt: "2026-09-14T18:00:00Z",
    startUtcOffsetSeconds: -14400,
    endUtcOffsetSeconds: -14400,
    overlapApproved: false,
    ...overrides
  };
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version")).rows[0]?.server_version)
    .toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-009 Foundation reusable location template bridge", () => {
  it("creates an immutable location template with exact minute-to-second grace and replay", async () => {
    const target = await fixture("template-owner");
    const key = randomUUID();
    const input = templateInput(target, { idempotencyKey: key });
    const first = await createLocationShiftTemplate(pool, input);
    const replay = await createLocationShiftTemplate(pool, input);
    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      locationId: target.locationA, name: "Opening shift", version: 1,
      graceBeforeSeconds: 1020, graceAfterSeconds: 2580
    });
    await expect(createLocationShiftTemplate(pool, { ...input, name: "Changed" }))
      .rejects.toMatchObject({ code: "BM409" });
    await expect(inspector.query(
      "UPDATE bm.location_shift_templates SET name = 'mutated' WHERE tenant_id = $1 AND id = $2",
      [target.tenantId, first.locationShiftTemplateId]
    )).rejects.toMatchObject({ code: "55000" });
  });

  it("enforces delegated partner and exact-location manager authority", async () => {
    const target = await fixture("template-delegation");
    const partner = await actor(target, "partner", "bridge-partner");
    const manager = await actor(target, "manager", "bridge-manager", target.locationA);
    await grantSchedules(target, partner.membershipId, target.locationA);
    await grantSchedules(target, manager.membershipId, target.locationA);
    await expect(createLocationShiftTemplate(pool, templateInput(target, {
      sessionId: partner.sessionId, name: "Partner template"
    }))).resolves.toMatchObject({ locationId: target.locationA });
    await expect(createLocationShiftTemplate(pool, templateInput(target, {
      sessionId: manager.sessionId, name: "Manager template"
    }))).resolves.toMatchObject({ locationId: target.locationA });
    await expect(createLocationShiftTemplate(pool, templateInput(target, {
      sessionId: manager.sessionId, locationId: target.locationB, name: "Wrong location"
    }))).rejects.toMatchObject({ code: "42501" });
  });

  it("denies employees, unassigned identities, and platform role alone", async () => {
    const target = await fixture("template-denials");
    const employee = await actor(target, "employee", "template-employee", target.locationA);
    const unassignedUser = await identity("template-unassigned");
    const administratorUser = await identity("template-admin");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUser]);
    const deniedSessions = [
      employee.sessionId,
      await session(unassignedUser, target.tenantId),
      await session(administratorUser, target.tenantId)
    ];
    for (const sessionId of deniedSessions) {
      await expect(createLocationShiftTemplate(pool, templateInput(target, { sessionId })))
        .rejects.toMatchObject({ code: "42501" });
    }
    const template = await createLocationShiftTemplate(pool, templateInput(target));
    for (const sessionId of [employee.sessionId, deniedSessions[2] ?? ""]) {
      await expect(createScheduleDraftIntent(pool, {
        sessionId, locationId: target.locationA,
        fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
        assignments: [{
          subjectMembershipId: employee.membershipId,
          locationShiftTemplateId: template.locationShiftTemplateId, weekdays: [1]
        }], idempotencyKey: randomUUID()
      })).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("bounds support mutation to exact FULL scope", async () => {
    const target = await fixture("template-support");
    const employee = await actor(target, "employee", "template-support-employee", target.locationA);
    const template = await createLocationShiftTemplate(pool, templateInput(target));
    const draft = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employee.membershipId,
        locationShiftTemplateId: template.locationShiftTemplateId, weekdays: [1]
      }], idempotencyKey: randomUUID()
    });
    const administratorUserId = await identity("template-support-admin");
    await pool.query("INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]);
    const startsAt = new Date(Date.now() - 60_000);
    const endsAt = new Date(Date.now() + 3_600_000);
    const readOnlyGrantId = await requestSupportGrant(pool, {
      tenantId: target.tenantId, administratorUserId, mode: "READ_ONLY",
      locations: [target.locationA], features: ["schedules"], actions: ["view"],
      fields: ["schedule"], startsAt, endsAt, idempotencyKey: randomUUID()
    });
    await approveSupportGrant(pool, {
      tenantId: target.tenantId, grantId: readOnlyGrantId,
      ownerUserId: target.owner.userId, authMethod: "passkey",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    const readOnlySession = await session(administratorUserId, target.tenantId, readOnlyGrantId);
    await expect(createLocationShiftTemplate(pool, templateInput(target, {
      sessionId: readOnlySession,
      supportGrantId: readOnlyGrantId
    }))).rejects.toMatchObject({ code: "42501" });
    await expect(getScheduleDraftIntent(pool, {
      sessionId: readOnlySession, supportGrantId: readOnlyGrantId,
      scheduleVersionId: draft.scheduleVersionId
    })).resolves.toMatchObject({ scheduleVersionId: draft.scheduleVersionId });
    await expect(resolveSchedulingEmployeeLocations(pool, {
      sessionId: readOnlySession, supportGrantId: readOnlyGrantId,
      locationId: target.locationA,
      subjects: [{ subjectMembershipId: employee.membershipId, localDate: "2026-09-14" }]
    })).resolves.toEqual([expect.objectContaining({ employeeLocationId: employee.employeeLocationId })]);

    const fullGrantId = await requestSupportGrant(pool, {
      tenantId: target.tenantId, administratorUserId, mode: "FULL",
      locations: [target.locationA], features: ["schedules"], actions: ["view", "create"],
      fields: ["schedule"], startsAt, endsAt, idempotencyKey: randomUUID()
    });
    await approveSupportGrant(pool, {
      tenantId: target.tenantId, grantId: fullGrantId,
      ownerUserId: target.owner.userId, authMethod: "passkey",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await expect(createLocationShiftTemplate(pool, templateInput(target, {
      sessionId: await session(administratorUserId, target.tenantId, fullGrantId),
      supportGrantId: fullGrantId, name: "Support template"
    }))).resolves.toMatchObject({ locationId: target.locationA });
  });
});

describe("BM-009 Foundation persisted draft and resolver", () => {
  it("persists the full draft intent, generates an internal label, and replays", async () => {
    const target = await fixture("draft-persistence");
    const employee = await actor(target, "employee", "draft-employee", target.locationA);
    const template = await createLocationShiftTemplate(pool, templateInput(target));
    const key = randomUUID();
    const input = {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employee.membershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [5, 1, 3]
      }], idempotencyKey: key
    };
    const first = await createScheduleDraftIntent(pool, input);
    expect(await createScheduleDraftIntent(pool, input)).toEqual(first);
    expect(await createScheduleDraftIntent(pool, {
      ...input,
      assignments: [{
        subjectMembershipId: employee.membershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [1, 3, 5]
      }]
    })).toEqual(first);
    await expect(createScheduleDraftIntent(pool, {
      ...input, throughDate: "2026-09-21"
    })).rejects.toMatchObject({ code: "BM409" });
    const persisted = await getScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: first.scheduleVersionId
    });
    expect(persisted).toMatchObject({
      state: "draft", fromDate: "2026-09-14", throughDate: "2026-09-20",
      timezone: "America/New_York",
      assignmentIntents: [{
        subjectMembershipId: employee.membershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [1, 3, 5],
        template: { graceBeforeSeconds: 1020, graceAfterSeconds: 2580 }
      }]
    });
    const label = await inspector.query<{ label: string }>(
      "SELECT label FROM bm.schedule_versions WHERE tenant_id = $1 AND id = $2",
      [target.tenantId, first.scheduleVersionId]
    );
    expect(label.rows[0]?.label).toBe("BM-009 draft 2026-09-14..2026-09-20");
  });

  it("rejects timezone mismatch, foreign membership, and wrong-location templates without leaks", async () => {
    const target = await fixture("draft-isolation");
    const foreign = await fixture("draft-foreign");
    const employeeA = await actor(target, "employee", "draft-local", target.locationA);
    const employeeB = await actor(target, "employee", "draft-wrong-location", target.locationB);
    const templateA = await createLocationShiftTemplate(pool, templateInput(target));
    const templateB = await createLocationShiftTemplate(pool, templateInput(target, {
      locationId: target.locationB, name: "Location B"
    }));
    const foreignTemplate = await createLocationShiftTemplate(pool, templateInput(foreign));
    const base = {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      idempotencyKey: randomUUID()
    };
    await expect(createScheduleDraftIntent(pool, {
      ...base, timezone: "UTC", assignments: [{
        subjectMembershipId: employeeA.membershipId,
        locationShiftTemplateId: templateA.locationShiftTemplateId, weekdays: [1]
      }]
    })).rejects.toMatchObject({ code: "BM422" });
    for (const assignment of [
      { subjectMembershipId: foreign.owner.membershipId, locationShiftTemplateId: templateA.locationShiftTemplateId, weekdays: [1] },
      { subjectMembershipId: employeeB.membershipId, locationShiftTemplateId: templateA.locationShiftTemplateId, weekdays: [1] },
      { subjectMembershipId: employeeA.membershipId, locationShiftTemplateId: templateB.locationShiftTemplateId, weekdays: [1] },
      { subjectMembershipId: employeeA.membershipId, locationShiftTemplateId: foreignTemplate.locationShiftTemplateId, weekdays: [1] }
    ]) {
      await expect(createScheduleDraftIntent(pool, {
        ...base, assignments: [assignment], idempotencyKey: randomUUID()
      })).rejects.toMatchObject({ code: "BM404" });
    }
  });

  it("resolves exact effective employee-location relationships and denies coworker discovery", async () => {
    const target = await fixture("resolver");
    const employee = await actor(
      target, "employee", "resolver-employee", target.locationA, "2026-09-14", "2026-09-18"
    );
    expect(await resolveSchedulingEmployeeLocations(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      subjects: [{ subjectMembershipId: employee.membershipId, localDate: "2026-09-14" }]
    })).toEqual([{
      subjectMembershipId: employee.membershipId, localDate: "2026-09-14",
      employeeLocationId: employee.employeeLocationId
    }]);
    expect(await resolveSchedulingEmployeeLocations(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      subjects: [{ subjectMembershipId: employee.membershipId, localDate: "2026-09-19" }]
    })).toBeNull();
    expect(await resolveSchedulingEmployeeLocations(pool, {
      sessionId: employee.sessionId, locationId: target.locationA,
      subjects: [{ subjectMembershipId: employee.membershipId, localDate: "2026-09-14" }]
    })).toBeNull();
    const foreign = await fixture("resolver-foreign");
    expect(await resolveSchedulingEmployeeLocations(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      subjects: [{ subjectMembershipId: foreign.owner.membershipId, localDate: "2026-09-14" }]
    })).toBeNull();
    await inspector.query(
      `UPDATE bm.tenant_memberships
          SET status = 'revoked', revoked_at = transaction_timestamp(),
              version = version + 1, updated_at = transaction_timestamp()
        WHERE tenant_id = $1 AND id = $2`,
      [target.tenantId, employee.membershipId]
    );
    expect(await resolveSchedulingEmployeeLocations(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      subjects: [{ subjectMembershipId: employee.membershipId, localDate: "2026-09-14" }]
    })).toBeNull();
  });
});

describe("BM-009 Foundation publication and override context", () => {
  it("rejects membership, template, weekday, date, and local-time swaps", async () => {
    const target = await fixture("publish-validation");
    const employee = await actor(target, "employee", "publish-employee", target.locationA);
    const otherEmployee = await actor(target, "employee", "publish-other", target.locationA);
    const { template, draft } = await templateAndDraft(target, employee);
    const otherTemplate = await createLocationShiftTemplate(pool, templateInput(target, { name: "Other" }));
    const invalid = [
      materialized(employee, otherTemplate.locationShiftTemplateId),
      materialized(otherEmployee, template.locationShiftTemplateId),
      materialized(employee, template.locationShiftTemplateId, {
        subjectMembershipId: employee.membershipId,
        employeeLocationId: otherEmployee.employeeLocationId ?? ""
      }),
      materialized(employee, template.locationShiftTemplateId, {
        localDate: "2026-09-15", localStartAt: "2026-09-15T06:00:00",
        localEndAt: "2026-09-15T14:00:00", resolvedStartAt: "2026-09-15T10:00:00Z",
        resolvedEndAt: "2026-09-15T18:00:00Z"
      }),
      materialized(employee, template.locationShiftTemplateId, {
        localDate: "2026-09-21", localStartAt: "2026-09-21T06:00:00",
        localEndAt: "2026-09-21T14:00:00", resolvedStartAt: "2026-09-21T10:00:00Z",
        resolvedEndAt: "2026-09-21T18:00:00Z"
      }),
      materialized(employee, template.locationShiftTemplateId, {
        localStartAt: "2026-09-14T07:00:00", resolvedStartAt: "2026-09-14T11:00:00Z"
      })
    ];
    for (const assignment of invalid) {
      await expect(publishScheduleDraftIntent(pool, {
        sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
        expectedScheduleVersion: draft.version, assignments: [assignment],
        idempotencyKey: randomUUID()
      })).rejects.toMatchObject({ code: "BM422" });
    }
    const count = await inspector.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM bm.shift_assignments WHERE schedule_version_id = $1",
      [draft.scheduleVersionId]
    );
    expect(count.rows[0]?.count).toBe(0);
  });

  it("rejects BM-009 responsibility injection atomically and preserves valid override facts", async () => {
    const target = await fixture("publish-success");
    const employee = await actor(target, "employee", "publish-success-employee", target.locationA);
    const { template, draft } = await templateAndDraft(target, employee);
    await updateScheduleLocationSettings(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      expectedVersion: 1, graceBeforeSeconds: 1, graceAfterSeconds: 2,
      idempotencyKey: randomUUID()
    });
    const published = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(employee, template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    });
    const assignmentId = published.assignmentIds[0];
    if (assignmentId === undefined) throw new Error("Published assignment missing.");
    const context = await getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: draft.scheduleVersionId, assignmentId
    });
    expect(context).toMatchObject({
      assignmentId, subjectMembershipId: employee.membershipId,
      employeeLocationId: employee.employeeLocationId,
      graceBeforeSeconds: 1020, graceAfterSeconds: 2580,
      sourceShiftTemplateId: null,
      sourceLocationShiftTemplateId: template.locationShiftTemplateId,
      responsibilities: []
    });
    expect((await getScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId
    }))?.state).toBe("published");
    const replacement = {
      employeeLocationId: employee.employeeLocationId ?? "",
      localStartAt: "2026-09-14T07:00:00",
      localEndAt: "2026-09-14T15:00:00",
      resolvedStartAt: "2026-09-14T11:00:00Z",
      resolvedEndAt: "2026-09-14T19:00:00Z",
      startUtcOffsetSeconds: -14400,
      endUtcOffsetSeconds: -14400,
      responsibilities: context?.responsibilities ?? [],
      overlapApproved: false
    };
    const substitutedTemplate = await createLocationShiftTemplate(pool, templateInput(target, {
      name: "Substituted lineage"
    }));
    await expect(inspector.query(
      `INSERT INTO bm.shift_assignments (
         tenant_id, id, location_id, employee_location_assignment_id,
         schedule_version_id, configuration_snapshot_id,
         source_location_shift_template_id,
         local_assignment_date, local_start_at, local_end_at,
         resolved_start_at, resolved_end_at, timezone_snapshot,
         start_utc_offset_seconds, end_utc_offset_seconds,
         grace_before_seconds, grace_after_seconds, supersedes_assignment_id,
         created_by_actor_id, published_by_actor_id
       )
       SELECT
         target.tenant_id, $3, target.location_id, target.employee_location_assignment_id,
         target.schedule_version_id, target.configuration_snapshot_id, $4,
         target.local_assignment_date, target.local_start_at, target.local_end_at,
         target.resolved_start_at, target.resolved_end_at, target.timezone_snapshot,
         target.start_utc_offset_seconds, target.end_utc_offset_seconds,
         target.grace_before_seconds, target.grace_after_seconds, target.id,
         target.created_by_actor_id, target.published_by_actor_id
       FROM bm.shift_assignments AS target
       WHERE target.tenant_id = $1 AND target.id = $2`,
      [target.tenantId, assignmentId, randomUUID(), substitutedTemplate.locationShiftTemplateId]
    )).rejects.toMatchObject({ code: "BM422" });
    const deniedKey = randomUUID();
    const residue = async () => (await inspector.query<{
      target_state: string;
      target_version: number;
      superseded_by_assignment_id: string | null;
      replacements: number;
      overrides: number;
      success_audits: number;
      publication_events: number;
      idempotency_records: number;
    }>(
      `SELECT
         target.state AS target_state,
         target.version AS target_version,
         target.superseded_by_assignment_id,
         (SELECT count(*)::int FROM bm.shift_assignments AS replacement
           WHERE replacement.tenant_id = target.tenant_id
             AND replacement.supersedes_assignment_id = target.id) AS replacements,
         (SELECT count(*)::int FROM bm.schedule_overrides AS override
           WHERE override.tenant_id = target.tenant_id
             AND override.target_assignment_id = target.id) AS overrides,
         (SELECT count(*)::int FROM bm.audit_events AS audit
           WHERE audit.tenant_id = target.tenant_id
             AND audit.action = 'schedule.override.applied'
             AND audit.details->>'target_assignment_id' = target.id::text) AS success_audits,
         (SELECT count(*)::int FROM bm.outbox_events AS event
           WHERE event.tenant_id = target.tenant_id
             AND event.aggregate_id = target.schedule_version_id
             AND event.event_type = 'schedule.published.v1') AS publication_events,
         (SELECT count(*)::int FROM bm.idempotency_records AS command
           WHERE command.tenant_id = target.tenant_id
             AND command.actor_id = $3
             AND command.operation = 'schedule.override.apply'
             AND command.idempotency_key = $2) AS idempotency_records
       FROM bm.shift_assignments AS target
       WHERE target.tenant_id = $1 AND target.id = $4`,
      [target.tenantId, deniedKey, target.owner.userId, assignmentId]
    )).rows[0];
    const beforeDenial = await residue();
    await expect(applyScheduleOverride(pool, {
      sessionId: target.owner.sessionId,
      targetAssignmentId: assignmentId, expectedTargetVersion: 1,
      expectedScheduleVersion: published.version,
      replacement: { ...replacement, responsibilities: ["operations"] },
      idempotencyKey: deniedKey
    })).rejects.toMatchObject({ code: "BM422" });
    expect(await residue()).toEqual(beforeDenial);

    const override = await applyScheduleOverride(pool, {
      sessionId: target.owner.sessionId,
      targetAssignmentId: assignmentId, expectedTargetVersion: 1,
      expectedScheduleVersion: published.version,
      replacement, idempotencyKey: deniedKey
    });
    expect(await getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: draft.scheduleVersionId,
      assignmentId: override.resultingAssignmentId
    })).toMatchObject({
      sourceLocationShiftTemplateId: template.locationShiftTemplateId,
      graceBeforeSeconds: 1020, graceAfterSeconds: 2580, responsibilities: []
    });
    await expect(applyScheduleOverride(pool, {
      sessionId: target.owner.sessionId,
      targetAssignmentId: assignmentId, expectedTargetVersion: 1,
      expectedScheduleVersion: published.version,
      replacement: { ...replacement, responsibilities: ["operations"] },
      idempotencyKey: deniedKey
    })).rejects.toMatchObject({ code: "BM409" });
  });

  it("revalidates employee-location authority at publication after resolution", async () => {
    const target = await fixture("publish-revocation");
    const employee = await actor(target, "employee", "publish-revoked-employee", target.locationA);
    const { template, draft } = await templateAndDraft(target, employee);
    expect(await resolveSchedulingEmployeeLocations(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      subjects: [{ subjectMembershipId: employee.membershipId, localDate: "2026-09-14" }]
    })).not.toBeNull();
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status = 'inactive', version = version + 1, updated_at = transaction_timestamp()
        WHERE tenant_id = $1 AND id = $2`,
      [target.tenantId, employee.employeeLocationId]
    );
    await expect(publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(employee, template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
  });

  it("returns no override context outside the exact tenant, location, and schedule", async () => {
    const target = await fixture("override-context");
    const employee = await actor(target, "employee", "override-employee", target.locationA);
    const wrongLocationManager = await actor(
      target, "manager", "override-wrong-location-manager", target.locationB
    );
    await grantSchedules(target, wrongLocationManager.membershipId, target.locationB, ["view", "approve"]);
    const { template, draft } = await templateAndDraft(target, employee);
    const published = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(employee, template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    });
    const assignmentId = published.assignmentIds[0] ?? "";
    const replacement = {
      employeeLocationId: employee.employeeLocationId ?? "",
      localStartAt: "2026-09-14T07:00:00",
      localEndAt: "2026-09-14T15:00:00",
      resolvedStartAt: "2026-09-14T11:00:00Z",
      resolvedEndAt: "2026-09-14T19:00:00Z",
      startUtcOffsetSeconds: -14400,
      endUtcOffsetSeconds: -14400,
      responsibilities: [] as const,
      overlapApproved: false
    };
    expect(await getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationB,
      scheduleVersionId: draft.scheduleVersionId, assignmentId
    })).toBeNull();
    await expect(applyScheduleOverride(pool, {
      sessionId: wrongLocationManager.sessionId,
      targetAssignmentId: assignmentId, expectedTargetVersion: 1,
      expectedScheduleVersion: published.version,
      replacement, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "42501" });
    const foreign = await fixture("override-foreign");
    expect(await getScheduleAssignmentContext(pool, {
      sessionId: foreign.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: draft.scheduleVersionId, assignmentId
    })).toBeNull();
    await expect(applyScheduleOverride(pool, {
      sessionId: foreign.owner.sessionId,
      targetAssignmentId: assignmentId, expectedTargetVersion: 1,
      expectedScheduleVersion: published.version,
      replacement, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM404" });
    expect((await inspector.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM bm.schedule_overrides WHERE target_assignment_id = $1",
      [assignmentId]
    )).rows[0]?.count).toBe(0);
  });

  it("keeps bridge tables behind forced RLS and command-only ACLs", async () => {
    const tables = [
      "location_shift_templates", "schedule_draft_intents", "schedule_draft_assignment_intents"
    ];
    const rls = await inspector.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE oid = ANY($1::regclass[]) ORDER BY relname`,
      [tables.map((table) => `bm.${table}`)]
    );
    expect(rls.rows).toHaveLength(tables.length);
    expect(rls.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);
    const direct = await inspector.query<{ role_name: string; table_name: string; privilege_type: string }>(
      `SELECT grantee AS role_name, table_name, privilege_type
         FROM information_schema.role_table_grants
        WHERE table_schema = 'bm' AND table_name = ANY($1::text[])
          AND grantee IN ('bm_app','bm_worker','PUBLIC')`,
      [tables]
    );
    expect(direct.rows).toEqual([]);
    const functions = await inspector.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_proc AS procedure
        JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
       WHERE namespace.nspname = 'bm'
         AND procedure.proname = ANY($1::text[])
         AND procedure.prosecdef
         AND procedure.proconfig @> ARRAY['search_path=pg_catalog']::text[]`,
      [[
        "create_location_shift_template", "create_schedule_draft_intent",
        "get_schedule_draft_intent", "resolve_scheduling_employee_locations",
        "publish_schedule_draft_intent", "get_schedule_assignment_context"
      ]]
    );
    expect(functions.rows[0]?.count).toBe(6);
  });
});

describe("BM-009 current published schedule projection", () => {
  it("distinguishes authorized empty from inaccessible and enforces management/support scope", async () => {
    const target = await fixture("projection-empty");
    const foreign = await fixture("projection-empty-foreign");
    const manager = await actor(target, "manager", "projection-empty-manager", target.locationA);
    const employee = await actor(target, "employee", "projection-empty-employee", target.locationA);
    const partner = await actor(target, "partner", "projection-empty-partner");
    await expect(getCurrentPublishedScheduleProjection(pool, {
      sessionId: partner.sessionId, locationId: target.locationA
    })).resolves.toBeNull();
    await grantSchedules(target, partner.membershipId, target.locationA, ["view"]);
    await grantSchedules(target, manager.membershipId, target.locationA, ["view"]);
    await grantSchedules(target, employee.membershipId, target.locationA, ["view"]);

    await expect(getCurrentPublishedScheduleProjection(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA
    })).resolves.toEqual({
      locationId: target.locationA,
      locationLabel: "Synthetic projection-empty A",
      timezone: "America/New_York",
      currentScheduleVersionId: null,
      currentScheduleVersion: null,
      scheduleStatus: null,
      fromDate: null,
      throughDate: null,
      assignments: []
    });
    await expect(getCurrentPublishedScheduleProjection(pool, {
      sessionId: manager.sessionId, locationId: target.locationA
    })).resolves.toMatchObject({ locationId: target.locationA, assignments: [] });
    await expect(getCurrentPublishedScheduleProjection(pool, {
      sessionId: partner.sessionId, locationId: target.locationA
    })).resolves.toMatchObject({ locationId: target.locationA, assignments: [] });
    const unassignedSession = await session(await identity("projection-unassigned"), target.tenantId);
    for (const input of [
      { sessionId: manager.sessionId, locationId: target.locationB },
      { sessionId: employee.sessionId, locationId: target.locationA },
      { sessionId: unassignedSession, locationId: target.locationA },
      { sessionId: foreign.owner.sessionId, locationId: target.locationA },
      { sessionId: target.owner.sessionId, locationId: foreign.locationA }
    ]) {
      await expect(getCurrentPublishedScheduleProjection(pool, input)).resolves.toBeNull();
    }

    const administratorUserId = await identity("projection-support-admin");
    await pool.query(
      "INSERT INTO bm_auth.platform_administrators (user_id) VALUES ($1)", [administratorUserId]
    );
    await expect(getCurrentPublishedScheduleProjection(pool, {
      sessionId: await session(administratorUserId, target.tenantId),
      locationId: target.locationA
    })).resolves.toBeNull();

    const startsAt = new Date(Date.now() - 60_000);
    const endsAt = new Date(Date.now() + 3_600_000);
    for (const mode of ["READ_ONLY", "FULL"] as const) {
      const grantId = await requestSupportGrant(pool, {
        tenantId: target.tenantId, administratorUserId, mode,
        locations: [target.locationA], features: ["schedules"], actions: ["view"],
        fields: ["schedule"], startsAt, endsAt, idempotencyKey: randomUUID()
      });
      await approveSupportGrant(pool, {
        tenantId: target.tenantId, grantId, ownerUserId: target.owner.userId,
        authMethod: "passkey", expectedVersion: 1, idempotencyKey: randomUUID()
      });
      const supportSessionId = await session(administratorUserId, target.tenantId, grantId);
      await expect(getCurrentPublishedScheduleProjection(pool, {
        sessionId: supportSessionId, supportGrantId: grantId, locationId: target.locationA
      })).resolves.toMatchObject({ locationId: target.locationA, assignments: [] });
      await expect(getCurrentPublishedScheduleProjection(pool, {
        sessionId: supportSessionId, supportGrantId: grantId, locationId: target.locationB
      })).resolves.toBeNull();
      const expiredGrantId = await requestSupportGrant(pool, {
        tenantId: target.tenantId, administratorUserId, mode,
        locations: [target.locationA], features: ["schedules"], actions: ["view"],
        fields: ["schedule"], startsAt: new Date(Date.now() - 7_200_000),
        endsAt: new Date(Date.now() - 3_600_000), idempotencyKey: randomUUID()
      });
      await approveSupportGrant(pool, {
        tenantId: target.tenantId, grantId: expiredGrantId, ownerUserId: target.owner.userId,
        authMethod: "passkey", expectedVersion: 1, idempotencyKey: randomUUID()
      });
      const expiredSessionId = await session(
        administratorUserId, target.tenantId, expiredGrantId
      );
      await expect(getCurrentPublishedScheduleProjection(pool, {
        sessionId: expiredSessionId, supportGrantId: expiredGrantId, locationId: target.locationA
      })).resolves.toBeNull();
      await revokeSupportGrant(pool, {
        tenantId: target.tenantId, grantId, ownerUserId: target.owner.userId,
        expectedVersion: 2, idempotencyKey: randomUUID()
      });
      await expect(getCurrentPublishedScheduleProjection(pool, {
        sessionId: supportSessionId, supportGrantId: grantId, locationId: target.locationA
      })).resolves.toBeNull();
    }
  });

  it("returns only current published rows and retains immutable subject lineage after revocation", async () => {
    const target = await fixture("projection-facts");
    const original = await actor(target, "employee", "projection-original", target.locationA);
    const replacement = await actor(target, "employee", "projection-replacement", target.locationA);
    const { template, draft } = await templateAndDraft(target, original);
    const second = materialized(original, template.locationShiftTemplateId, {
      localDate: "2026-09-16",
      localStartAt: "2026-09-16T06:00:00",
      localEndAt: "2026-09-16T14:00:00",
      resolvedStartAt: "2026-09-16T10:00:00Z",
      resolvedEndAt: "2026-09-16T18:00:00Z"
    });
    const published = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(original, template.locationShiftTemplateId), second],
      idempotencyKey: randomUUID()
    });
    const targetAssignmentId = published.assignmentIds[0] ?? "";
    const revokedAssignmentId = published.assignmentIds[1] ?? "";
    const override = await applyScheduleOverride(pool, {
      sessionId: target.owner.sessionId,
      targetAssignmentId, expectedTargetVersion: 1,
      expectedScheduleVersion: published.version,
      replacement: {
        employeeLocationId: replacement.employeeLocationId ?? "",
        localStartAt: "2026-09-14T07:00:00",
        localEndAt: "2026-09-14T15:00:00",
        resolvedStartAt: "2026-09-14T11:00:00Z",
        resolvedEndAt: "2026-09-14T19:00:00Z",
        startUtcOffsetSeconds: -14400,
        endUtcOffsetSeconds: -14400,
        responsibilities: [],
        overlapApproved: false
      },
      idempotencyKey: randomUUID()
    });
    const revoked = await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId,
      assignmentId: revokedAssignmentId,
      expectedAssignmentVersion: 1,
      expectedScheduleVersion: override.scheduleVersion,
      reason: "Synthetic projection filter",
      idempotencyKey: randomUUID()
    });
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status = 'inactive', version = version + 1, updated_at = transaction_timestamp()
        WHERE tenant_id = $1 AND id = $2`,
      [target.tenantId, replacement.employeeLocationId]
    );
    await inspector.query(
      `UPDATE bm.tenant_memberships
          SET status = 'revoked', revoked_at = transaction_timestamp(),
              version = version + 1, updated_at = transaction_timestamp()
        WHERE tenant_id = $1 AND id = $2`,
      [target.tenantId, replacement.membershipId]
    );

    const projection = await getCurrentPublishedScheduleProjection(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA
    });
    expect(projection).toMatchObject({
      locationId: target.locationA,
      currentScheduleVersionId: draft.scheduleVersionId,
      currentScheduleVersion: revoked.scheduleVersion,
      scheduleStatus: "published",
      fromDate: "2026-09-14",
      throughDate: "2026-09-20"
    });
    expect(projection?.assignments).toEqual([expect.objectContaining({
      assignmentId: override.resultingAssignmentId,
      scheduleVersionId: draft.scheduleVersionId,
      subjectMembershipId: replacement.membershipId,
      locationId: target.locationA,
      locationLabel: "Synthetic projection-facts A",
      timezone: "America/New_York",
      localDate: "2026-09-14",
      resolvedStartAt: "2026-09-14T11:00:00+00:00",
      resolvedEndAt: "2026-09-14T19:00:00+00:00",
      graceBeforeSeconds: 1020,
      graceAfterSeconds: 2580,
      responsibilities: [],
      state: "published"
    })]);
    await expect(getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: draft.scheduleVersionId, assignmentId: targetAssignmentId
    })).resolves.toMatchObject({
      state: "superseded", supersededByAssignmentId: override.resultingAssignmentId
    });
    await expect(getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: draft.scheduleVersionId, assignmentId: override.resultingAssignmentId
    })).resolves.toMatchObject({
      subjectMembershipId: replacement.membershipId,
      employeeLocationId: replacement.employeeLocationId,
      supersededByAssignmentId: null
    });
  });

  it("selects only the newest current published schedule", async () => {
    const target = await fixture("projection-current");
    const employee = await actor(target, "employee", "projection-current-employee", target.locationA);
    const first = await templateAndDraft(target, employee);
    const firstPublication = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: first.draft.scheduleVersionId,
      expectedScheduleVersion: first.draft.version,
      assignments: [materialized(employee, first.template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    });
    const secondTemplate = await createLocationShiftTemplate(pool, templateInput(target, {
      name: "Replacement current schedule"
    }));
    const secondDraft = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-21", throughDate: "2026-09-27", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employee.membershipId,
        locationShiftTemplateId: secondTemplate.locationShiftTemplateId,
        weekdays: [1]
      }], idempotencyKey: randomUUID()
    });
    const secondAssignment = materialized(employee, secondTemplate.locationShiftTemplateId, {
      localDate: "2026-09-21",
      localStartAt: "2026-09-21T06:00:00",
      localEndAt: "2026-09-21T14:00:00",
      resolvedStartAt: "2026-09-21T10:00:00Z",
      resolvedEndAt: "2026-09-21T18:00:00Z"
    });
    const secondPublication = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: secondDraft.scheduleVersionId,
      expectedScheduleVersion: secondDraft.version, assignments: [secondAssignment],
      idempotencyKey: randomUUID()
    });
    const projection = await getCurrentPublishedScheduleProjection(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA
    });
    expect(projection?.currentScheduleVersionId).toBe(secondDraft.scheduleVersionId);
    expect(projection?.assignments.map((assignment) => assignment.assignmentId))
      .toEqual(secondPublication.assignmentIds);
    expect(projection?.assignments).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ assignmentId: firstPublication.assignmentIds[0] })
    ]));
  });

  it("returns 1,000 current assignments in one bounded projection", async () => {
    const target = await fixture("projection-thousand");
    const employee = await actor(target, "employee", "projection-thousand-employee", target.locationA);
    const { template, draft } = await templateAndDraft(target, employee);
    const published = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(employee, template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    });
    await inspector.query(
      `INSERT INTO bm.shift_assignments (
         tenant_id, id, location_id, employee_location_assignment_id,
         schedule_version_id, configuration_snapshot_id,
         source_location_shift_template_id,
         local_assignment_date, local_start_at, local_end_at,
         resolved_start_at, resolved_end_at, timezone_snapshot,
         start_utc_offset_seconds, end_utc_offset_seconds,
         grace_before_seconds, grace_after_seconds,
         created_by_actor_id, published_by_actor_id
       )
       SELECT source.tenant_id, gen_random_uuid(), source.location_id,
              source.employee_location_assignment_id, source.schedule_version_id,
              source.configuration_snapshot_id, source.source_location_shift_template_id,
              source.local_assignment_date, source.local_start_at, source.local_end_at,
              source.resolved_start_at, source.resolved_end_at, source.timezone_snapshot,
              source.start_utc_offset_seconds, source.end_utc_offset_seconds,
              source.grace_before_seconds, source.grace_after_seconds,
              source.created_by_actor_id, source.published_by_actor_id
         FROM bm.shift_assignments AS source
        CROSS JOIN generate_series(1, 999)
        WHERE source.tenant_id = $1 AND source.id = $2`,
      [target.tenantId, published.assignmentIds[0]]
    );
    const projection = await getCurrentPublishedScheduleProjection(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA
    });
    expect(projection?.assignments).toHaveLength(1000);
    const ids = projection?.assignments.map((assignment) => assignment.assignmentId) ?? [];
    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(1000);
  });

  it("ignores forged policy GUCs and derives projection authority from the session", async () => {
    const target = await fixture("projection-guc-target");
    const foreign = await fixture("projection-guc-foreign");
    const result = await withTenantTransaction(pool, foreign.tenantId, async (client) => {
      await client.query("SELECT set_config('app.actor_id', $1, true)", [foreign.owner.userId]);
      return client.query<{ result: { locationId: string } | null }>(
        "SELECT bm.get_current_published_schedule_projection($1,NULL,$2) AS result",
        [target.owner.sessionId, target.locationA]
      );
    });
    expect(result.rows[0]?.result).toMatchObject({ locationId: target.locationA });
  });
});

describe("BM-009 timestamp portability", () => {
  it.each(["tomorrow", "through-today"] as const)(
    "keeps manager %s effective dates session-local inside both authorized reads",
    async (boundary) => {
      const target = await fixture(`timezone-manager-${boundary}`);
      const manager = await actor(target, "manager", `timezone-${boundary}`, target.locationA);
      const employee = await actor(target, "employee", `timezone-subject-${boundary}`, target.locationA);
      const { template, draft } = await templateAndDraft(target, employee);
      const published = await publishScheduleDraftIntent(pool, {
        sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
        expectedScheduleVersion: draft.version,
        assignments: [materialized(employee, template.locationShiftTemplateId)],
        idempotencyKey: randomUUID()
      });
      await withApplicationTransaction(pool, async (client) => {
        // These zones are 26 hours apart: at least one differs from UTC at every hour.
        const zone = (await client.query<{ zone: string }>(
          `SELECT zone FROM unnest(ARRAY['Etc/GMT+12', 'Pacific/Kiritimati']) AS zones(zone)
            WHERE (CURRENT_TIMESTAMP AT TIME ZONE zone)::date <>
                  (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
            ORDER BY (CURRENT_TIMESTAMP AT TIME ZONE zone)::date LIMIT 1`
        )).rows[0]?.zone;
        if (zone === undefined) throw new Error("A differing session date is required");
        await client.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        const settings = async () => (await client.query<{
          timezone: string; today: string; tomorrow: string; utc_date: string;
        }>(`SELECT current_setting('TimeZone') AS timezone,
                   to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today,
                   to_char(CURRENT_DATE + 1, 'YYYY-MM-DD') AS tomorrow,
                   to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc_date`
        )).rows[0];
        const before = await settings();
        if (before === undefined) throw new Error("Missing session settings");
        expect(before.today).not.toBe(before.utc_date);
        // Exact fixture only. Today's inclusive interval detects date substitution in
        // either direction; the independent tomorrow case checks early activation.
        const updated = await inspector.query(
          `UPDATE bm.employee_location_assignments SET active_from = $3::date,
                  active_until = $4::date WHERE tenant_id = $1 AND employee_membership_id = $2`,
          [target.tenantId, manager.membershipId,
            boundary === "tomorrow" ? before.tomorrow : before.today,
            boundary === "tomorrow" ? null : before.today]
        );
        expect(updated.rowCount).toBe(1);
        // Date edits reconcile existing grants; delegate after setting the fixture boundary.
        await grantSchedules(target, manager.membershipId, target.locationA, ["view"]);
        const projection = (await client.query<{ result: CurrentPublishedScheduleProjection | null }>(
          "SELECT bm.get_current_published_schedule_projection($1,NULL,$2) AS result",
          [manager.sessionId, target.locationA]
        )).rows[0]?.result;
        expect(await settings()).toEqual(before);
        const context = (await client.query<{ result: ScheduleAssignmentContext | null }>(
          "SELECT bm.get_schedule_assignment_context($1,NULL,$2,$3,$4) AS result",
          [manager.sessionId, target.locationA, draft.scheduleVersionId, published.assignmentIds[0]]
        )).rows[0]?.result;
        expect(await settings()).toEqual(before);
        if (boundary === "tomorrow") {
          expect(projection).toBeNull();
          expect(context).toBeNull();
        } else {
          expect(projection?.assignments, JSON.stringify(before)).toHaveLength(1);
          expect(context?.assignmentId).toBe(published.assignmentIds[0]);
        }
      });
    }
  );

  it.each([
    { precision: "whole seconds", startFraction: "", endFraction: "", revocation: "membership" },
    { precision: "microseconds", startFraction: ".123456", endFraction: ".654321", revocation: "employee-location" },
    { precision: "trimmed fractions", startFraction: ".12", endFraction: ".000001", revocation: "membership" }
  ])("preserves exact UTC $precision, local facts, replay and caller settings across timezones", async ({
    startFraction, endFraction, revocation
  }) => {
    const target = await fixture("timestamp-portability");
    const employee = await actor(target, "employee", "timestamp-employee", target.locationA);
    const { template, draft } = await templateAndDraft(target, employee);
    const published = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(employee, template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    });
    // Match the canonical Foundation representation on first execution and replay.
    // These strings never pass through Date (PostgreSQL supports six fractional digits).
    const replacement = {
      employeeLocationId: employee.employeeLocationId ?? "",
      localStartAt: `2026-09-14T07:00:00${startFraction}`,
      localEndAt: `2026-09-14T15:00:00${endFraction}`,
      resolvedStartAt: `2026-09-14T11:00:00${startFraction}+00:00`,
      resolvedEndAt: `2026-09-14T19:00:00${endFraction}+00:00`,
      startUtcOffsetSeconds: -14400, endUtcOffsetSeconds: -14400,
      responsibilities: [] as const, overlapApproved: false
    };
    const input = {
      sessionId: target.owner.sessionId, targetAssignmentId: published.assignmentIds[0] ?? "",
      expectedTargetVersion: 1, expectedScheduleVersion: published.version,
      replacement, idempotencyKey: randomUUID()
    };
    const first = await applyScheduleOverride(pool, input);
    if (revocation === "membership") {
      await inspector.query(
        `UPDATE bm.tenant_memberships SET status = 'revoked', revoked_at = transaction_timestamp(),
                version = version + 1, updated_at = transaction_timestamp()
          WHERE tenant_id = $1 AND id = $2`, [target.tenantId, employee.membershipId]
      );
    } else {
      await inspector.query(
        `UPDATE bm.employee_location_assignments SET status = 'inactive',
                version = version + 1, updated_at = transaction_timestamp()
          WHERE tenant_id = $1 AND id = $2`, [target.tenantId, employee.employeeLocationId]
      );
    }
    const expectedFacts = {
      localDate: "2026-09-14", timezone: "America/New_York", subjectMembershipId: employee.membershipId,
      localStartAt: replacement.localStartAt, localEndAt: replacement.localEndAt,
      resolvedStartAt: replacement.resolvedStartAt, resolvedEndAt: replacement.resolvedEndAt
    };
    const persisted = await inspector.query<{ same_start: boolean; same_end: boolean }>(
      `SELECT resolved_start_at = $2::timestamptz AS same_start,
              resolved_end_at = $3::timestamptz AS same_end
         FROM bm.shift_assignments WHERE tenant_id = $1 AND id = $4`,
      [target.tenantId, replacement.resolvedStartAt, replacement.resolvedEndAt, first.resultingAssignmentId]
    );
    expect(persisted.rows).toEqual([{ same_start: true, same_end: true }]);
    const retainedState = () => Promise.all([
      "shift_assignments", "schedule_versions", "schedule_overrides",
      "audit_events", "outbox_events", "idempotency_records"
    ].map(async (table) => (await inspector.query<{ facts: unknown }>(
      `SELECT COALESCE(jsonb_agg(to_jsonb(fact) ORDER BY to_jsonb(fact)::text), '[]'::jsonb) AS facts
         FROM bm.${table} AS fact WHERE tenant_id = $1`, [target.tenantId]
    )).rows[0]?.facts));
    const before = await retainedState();
    const nativeProjection = await getCurrentPublishedScheduleProjection(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA
    });
    expect(nativeProjection?.assignments).toEqual([expect.objectContaining(expectedFacts)]);
    const nativeContext = await getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: draft.scheduleVersionId, assignmentId: first.resultingAssignmentId
    });
    expect(nativeContext).toMatchObject(expectedFacts);

    // Only this checked-out transaction changes settings; suite/role/database defaults stay native.
    for (const timezone of ["UTC", "America/New_York", "Asia/Kathmandu"]) {
      await withApplicationTransaction(pool, async (client) => {
        await client.query("SELECT set_config('TimeZone', $1, true)", [timezone]);
        // JSON timestamp output must also remain ISO under non-ISO DateStyle.
        await client.query("SET LOCAL DateStyle = 'SQL, DMY'");
        const settings = async () => (await client.query<{ timezone: string; datestyle: string; today: string }>(
          `SELECT current_setting('TimeZone') AS timezone, current_setting('DateStyle') AS datestyle,
                  to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today`
        )).rows[0];
        const callerSettings = await settings();
        expect(callerSettings).toEqual({
          timezone, datestyle: "SQL, DMY", today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u)
        });
        const projection = (await client.query<{ result: CurrentPublishedScheduleProjection }>(
          "SELECT bm.get_current_published_schedule_projection($1,NULL,$2) AS result",
          [target.owner.sessionId, target.locationA]
        )).rows[0]?.result;
        expect(await settings()).toEqual(callerSettings);
        expect(projection?.assignments).toEqual([expect.objectContaining(expectedFacts)]);
        expect(JSON.stringify(projection)).toBe(JSON.stringify(nativeProjection));
        const context = (await client.query<{ result: ScheduleAssignmentContext }>(
          "SELECT bm.get_schedule_assignment_context($1,NULL,$2,$3,$4) AS result",
          [target.owner.sessionId, target.locationA, draft.scheduleVersionId, first.resultingAssignmentId]
        )).rows[0]?.result;
        expect(await settings()).toEqual(callerSettings);
        expect(context).toMatchObject(expectedFacts);
        expect(JSON.stringify(context)).toBe(JSON.stringify(nativeContext));
        if (context === undefined) throw new Error("Missing retained assignment context");
        const reconstructed = {
          employeeLocationId: context.employeeLocationId,
          localStartAt: context.localStartAt, localEndAt: context.localEndAt,
          resolvedStartAt: context.resolvedStartAt, resolvedEndAt: context.resolvedEndAt,
          startUtcOffsetSeconds: context.startUtcOffsetSeconds,
          endUtcOffsetSeconds: context.endUtcOffsetSeconds,
          responsibilities: context.responsibilities, overlapApproved: false
        };
        expect(reconstructed).toEqual(replacement);
        const payload = (facts: typeof replacement) => JSON.stringify({
          targetAssignmentId: input.targetAssignmentId,
          expectedTargetVersion: input.expectedTargetVersion,
          expectedScheduleVersion: input.expectedScheduleVersion,
          replacement: facts, reason: null
        });
        const fingerprints = await inspector.query<{ original: string; reconstructed: string; stored: string }>(
          `SELECT bm.schedule_command_hash($1::jsonb) AS original,
                  bm.schedule_command_hash($2::jsonb) AS reconstructed, request_hash AS stored
             FROM bm.idempotency_records
            WHERE tenant_id = $3 AND actor_id = $4 AND operation = 'schedule.override.apply'
              AND idempotency_key = $5`,
          [payload(replacement), payload(reconstructed), target.tenantId, target.owner.userId, input.idempotencyKey]
        );
        expect(fingerprints.rows).toEqual([{
          original: expect.any(String), reconstructed: fingerprints.rows[0]?.original,
          stored: fingerprints.rows[0]?.original
        }]);
        const replay = await client.query<{ result: unknown }>(
          "SELECT bm.apply_schedule_override($1,NULL,$2,$3,$4,$5::jsonb,NULL,$6) AS result",
          [input.sessionId, input.targetAssignmentId, input.expectedTargetVersion,
            input.expectedScheduleVersion, JSON.stringify(reconstructed), input.idempotencyKey]
        );
        expect(replay.rows[0]?.result).toEqual(first);
        expect(await settings()).toEqual(callerSettings);

        const empty = await client.query<{ result: CurrentPublishedScheduleProjection }>(
          "SELECT bm.get_current_published_schedule_projection($1,NULL,$2) AS result",
          [target.owner.sessionId, target.locationB]
        );
        expect(empty.rows[0]?.result.assignments).toEqual([]);
        expect(await settings()).toEqual(callerSettings);
        const denied = await client.query<{ result: null }>(
          "SELECT bm.get_schedule_assignment_context($1,NULL,$2,$3,$4) AS result",
          [target.owner.sessionId, target.locationB, draft.scheduleVersionId, first.resultingAssignmentId]
        );
        expect(denied.rows[0]?.result).toBeNull();
        expect(await settings()).toEqual(callerSettings);
        const deniedProjection = await client.query<{ result: null }>(
          "SELECT bm.get_current_published_schedule_projection($1,NULL,$2) AS result",
          [randomUUID(), target.locationA]
        );
        expect(deniedProjection.rows[0]?.result).toBeNull();
        expect(await settings()).toEqual(callerSettings);
        const missingContext = await client.query<{ result: null }>(
          "SELECT bm.get_schedule_assignment_context($1,NULL,$2,$3,$4) AS result",
          [target.owner.sessionId, target.locationA, draft.scheduleVersionId, randomUUID()]
        );
        expect(missingContext.rows[0]?.result).toBeNull();
        expect(await settings()).toEqual(callerSettings);
      });
    }
    // Reads and completed replays must not shift instants or mutate history/audit/outbox.
    expect(await retainedState()).toEqual(before);
  });
});

describe("BM-009 override replay hardening", () => {
  it.each(["membership", "employee-location"] as const)(
    "replays after replacement %s revocation and preserves conflict/stale ordering",
    async (revocation) => {
      const target = await fixture(`override-replay-${revocation}`);
      const original = await actor(target, "employee", `override-original-${revocation}`, target.locationA);
      const replacementActor = await actor(
        target, "employee", `override-replacement-${revocation}`, target.locationA
      );
      const { template, draft } = await templateAndDraft(target, original);
      const published = await publishScheduleDraftIntent(pool, {
        sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
        expectedScheduleVersion: draft.version,
        assignments: [materialized(original, template.locationShiftTemplateId)],
        idempotencyKey: randomUUID()
      });
      const targetAssignmentId = published.assignmentIds[0] ?? "";
      const replacement = {
        employeeLocationId: replacementActor.employeeLocationId ?? "",
        localStartAt: "2026-09-14T07:00:00",
        localEndAt: "2026-09-14T15:00:00",
        resolvedStartAt: "2026-09-14T11:00:00Z",
        resolvedEndAt: "2026-09-14T19:00:00Z",
        startUtcOffsetSeconds: -14400,
        endUtcOffsetSeconds: -14400,
        responsibilities: [] as const,
        overlapApproved: false
      };
      const key = randomUUID();
      const input = {
        sessionId: target.owner.sessionId,
        targetAssignmentId, expectedTargetVersion: 1,
        expectedScheduleVersion: published.version,
        replacement, idempotencyKey: key
      };
      const first = await applyScheduleOverride(pool, input);
      await expect(applyScheduleOverride(pool, input)).resolves.toEqual(first);

      if (revocation === "membership") {
        await inspector.query(
          `UPDATE bm.tenant_memberships
              SET status = 'revoked', revoked_at = transaction_timestamp(),
                  version = version + 1, updated_at = transaction_timestamp()
            WHERE tenant_id = $1 AND id = $2`,
          [target.tenantId, replacementActor.membershipId]
        );
      } else {
        await inspector.query(
          `UPDATE bm.employee_location_assignments
              SET status = 'inactive', version = version + 1, updated_at = transaction_timestamp()
            WHERE tenant_id = $1 AND id = $2`,
          [target.tenantId, replacementActor.employeeLocationId]
        );
      }
      await expect(applyScheduleOverride(pool, input)).resolves.toEqual(first);
      await expect(applyScheduleOverride(pool, {
        ...input, replacement: { ...replacement, localEndAt: "2026-09-14T16:00:00",
          resolvedEndAt: "2026-09-14T20:00:00Z" }
      })).rejects.toMatchObject({ code: "BM409" });

      const staleKey = randomUUID();
      await expect(applyScheduleOverride(pool, {
        ...input, idempotencyKey: staleKey
      })).rejects.toMatchObject({ code: "BM409" });
      expect((await inspector.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM bm.idempotency_records
          WHERE tenant_id = $1 AND actor_id = $2
            AND operation = 'schedule.override.apply' AND idempotency_key = $3`,
        [target.tenantId, target.owner.userId, staleKey]
      )).rows[0]?.count).toBe(0);
      expect((await inspector.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM bm.schedule_overrides WHERE target_assignment_id = $1",
        [targetAssignmentId]
      )).rows[0]?.count).toBe(1);
    }
  );

  it("denies replay after current caller scheduling authority is revoked", async () => {
    const target = await fixture("override-replay-caller");
    const manager = await actor(target, "manager", "override-replay-manager", target.locationA);
    const employee = await actor(target, "employee", "override-replay-caller-employee", target.locationA);
    const managerGrantId = await grantSchedules(
      target, manager.membershipId, target.locationA, ["view", "approve"]
    );
    const { template, draft } = await templateAndDraft(target, employee);
    const published = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(employee, template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    });
    const input = {
      sessionId: manager.sessionId,
      targetAssignmentId: published.assignmentIds[0] ?? "",
      expectedTargetVersion: 1,
      expectedScheduleVersion: published.version,
      replacement: {
        employeeLocationId: employee.employeeLocationId ?? "",
        localStartAt: "2026-09-14T07:00:00",
        localEndAt: "2026-09-14T15:00:00",
        resolvedStartAt: "2026-09-14T11:00:00Z",
        resolvedEndAt: "2026-09-14T19:00:00Z",
        startUtcOffsetSeconds: -14400,
        endUtcOffsetSeconds: -14400,
        responsibilities: [] as const,
        overlapApproved: false
      },
      idempotencyKey: randomUUID()
    };
    await expect(applyScheduleOverride(pool, input)).resolves.toMatchObject({ version: 1 });
    await revokePermission(pool, {
      tenantId: target.tenantId, actorUserId: target.owner.userId,
      grantId: managerGrantId, expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await expect(applyScheduleOverride(pool, input)).rejects.toMatchObject({ code: "42501" });
  });

  it("rejects a revoked target under a new key without mutation or idempotency residue", async () => {
    const target = await fixture("override-revoked-target");
    const employee = await actor(target, "employee", "override-revoked-target-employee", target.locationA);
    const { template, draft } = await templateAndDraft(target, employee);
    const published = await publishScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId,
      expectedScheduleVersion: draft.version,
      assignments: [materialized(employee, template.locationShiftTemplateId)],
      idempotencyKey: randomUUID()
    });
    const assignmentId = published.assignmentIds[0] ?? "";
    const revoked = await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId, assignmentId,
      expectedAssignmentVersion: 1, expectedScheduleVersion: published.version,
      reason: "Synthetic target revocation", idempotencyKey: randomUUID()
    });
    const key = randomUUID();
    await expect(applyScheduleOverride(pool, {
      sessionId: target.owner.sessionId, targetAssignmentId: assignmentId,
      expectedTargetVersion: revoked.assignmentVersion,
      expectedScheduleVersion: revoked.scheduleVersion,
      replacement: {
        employeeLocationId: employee.employeeLocationId ?? "",
        localStartAt: "2026-09-14T07:00:00",
        localEndAt: "2026-09-14T15:00:00",
        resolvedStartAt: "2026-09-14T11:00:00Z",
        resolvedEndAt: "2026-09-14T19:00:00Z",
        startUtcOffsetSeconds: -14400,
        endUtcOffsetSeconds: -14400,
        responsibilities: [], overlapApproved: false
      }, idempotencyKey: key
    })).rejects.toMatchObject({ code: "BM409" });
    expect((await inspector.query<{ overrides: number; commands: number }>(
      `SELECT
         (SELECT count(*)::int FROM bm.schedule_overrides
           WHERE tenant_id = $1 AND target_assignment_id = $2) AS overrides,
         (SELECT count(*)::int FROM bm.idempotency_records
           WHERE tenant_id = $1 AND actor_id = $3
             AND operation = 'schedule.override.apply' AND idempotency_key = $4) AS commands`,
      [target.tenantId, assignmentId, target.owner.userId, key]
    )).rows[0]).toEqual({ overrides: 0, commands: 0 });
  });

  it("keeps the new read and replaced functions on the hardened capability boundary", async () => {
    const rows = await inspector.query<{
      proname: string; owner: string; secure: boolean; fixed_path: boolean;
      app_execute: boolean; worker_execute: boolean; public_execute: boolean; has_timezone: boolean;
    }>(
      `SELECT procedure.proname,
              pg_get_userbyid(procedure.proowner) AS owner,
              procedure.prosecdef AS secure,
              procedure.proconfig @> ARRAY['search_path=pg_catalog']::text[] AS fixed_path,
              EXISTS (SELECT 1 FROM unnest(procedure.proconfig) AS config(setting)
                       WHERE lower(split_part(setting, '=', 1)) = 'timezone') AS has_timezone,
              has_function_privilege('bm_app', procedure.oid, 'EXECUTE') AS app_execute,
              has_function_privilege('bm_worker', procedure.oid, 'EXECUTE') AS worker_execute,
              has_function_privilege('public', procedure.oid, 'EXECUTE') AS public_execute
         FROM pg_proc AS procedure
         JOIN pg_namespace AS namespace ON namespace.oid = procedure.pronamespace
        WHERE namespace.nspname = 'bm'
          AND procedure.proname = ANY($1::text[])
        ORDER BY procedure.proname`,
      [[
        "apply_schedule_override", "get_current_published_schedule_projection",
        "get_schedule_assignment_context"
      ]]
    );
    expect(rows.rows).toHaveLength(3);
    for (const row of rows.rows) {
      expect(row).toMatchObject({
        owner: "bm_queue_executor", secure: true, fixed_path: true,
        app_execute: true, worker_execute: false, public_execute: false
      });
      expect(row.has_timezone).toBe(false);
    }
    // Include nested helpers: no Foundation function may alter CURRENT_DATE via a GUC.
    expect((await inspector.query(
      `SELECT proname FROM pg_proc JOIN pg_namespace ON pg_namespace.oid = pronamespace
        WHERE nspname = 'bm' AND EXISTS (
          SELECT 1 FROM unnest(proconfig) AS config(setting)
           WHERE lower(split_part(setting, '=', 1)) = 'timezone')`
    )).rows).toEqual([]);
  });
});
