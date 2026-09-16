import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  applyScheduleOverride,
  approveSupportGrant,
  assignLocation,
  createDatabasePool,
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  createTenantFoundation,
  delegatePermission,
  getScheduleAssignmentContext,
  getScheduleDraftIntent,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleDraftIntent,
  requestSupportGrant,
  resolveSchedulingEmployeeLocations,
  updateScheduleLocationSettings,
  withTenantTransaction,
  type PublishedDraftAssignmentInput
} from "@bm/database";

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
