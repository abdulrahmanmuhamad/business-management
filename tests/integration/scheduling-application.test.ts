import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  changeMembership,
  createDatabasePool,
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  createTenantFoundation,
  getScheduleAssignmentContext,
  listDatedShiftAssignments,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  withTenantTransaction,
  type PublishedDraftAssignmentInput
} from "@bm/database";
import {
  applyPersistedScheduleOverride,
  commitSchedulePublication,
  listLocationScheduleAssignments,
  prepareSchedulePublication,
  projectScheduleAssignments,
  SchedulingNotFoundError
} from "../../apps/web/lib/scheduling.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const pool = createDatabasePool(testDatabaseUrl);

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

async function session(userId: string, tenantId: string): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO bm_auth.sessions
       (id, user_id, token, expires_at, auth_method, authenticated_at, selected_tenant_id)
     VALUES ($1, $2, $3, statement_timestamp() + interval '4 hours', 'passkey',
             statement_timestamp(), $4)`,
    [id, userId, randomUUID().replaceAll("-", ""), tenantId]
  );
  return id;
}

async function identity(label: string): Promise<string> {
  return provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`, name: `Synthetic ${label}`, emailVerified: true
  });
}

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID(), legalEntityId = randomUUID();
  const locationA = randomUUID(), locationB = randomUUID();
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
  const userId = await identity(`${label}-owner`);
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  return {
    tenantId, legalEntityId, locationA, locationB,
    owner: { userId, membershipId, sessionId: await session(userId, tenantId) }
  };
}

async function employee(target: Fixture, label: string, locationId = target.locationA): Promise<Actor> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectUserId: userId, role: "employee", idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    membershipId, locationId, role: "employee", activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return { userId, membershipId, employeeLocationId, sessionId: await session(userId, target.tenantId) };
}

async function draft(target: Fixture, subject: Actor) {
  const template = await createLocationShiftTemplate(pool, {
    sessionId: target.owner.sessionId, locationId: target.locationA,
    name: "Opening shift", localStartTime: "06:00", localEndTime: "14:00", endDayOffset: 0,
    graceBeforeMinutes: 17, graceAfterMinutes: 43, idempotencyKey: randomUUID()
  });
  const created = await createScheduleDraftIntent(pool, {
    sessionId: target.owner.sessionId, locationId: target.locationA,
    fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
    assignments: [{
      subjectMembershipId: subject.membershipId,
      locationShiftTemplateId: template.locationShiftTemplateId,
      weekdays: [1, 3]
    }], idempotencyKey: randomUUID()
  });
  return { template, created };
}

afterAll(async () => pool.end());

describe("BM-009 application publication bridge", () => {
  it("materializes persisted intent, resolves the exact employee-location, and preserves grace", async () => {
    const target = await fixture("app-publish");
    const subject = await employee(target, "app-publish-employee");
    const setup = await draft(target, subject);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    expect(prepared.assignments).toHaveLength(2);
    expect(prepared.assignments.every((assignment) =>
      assignment.employeeLocationId === subject.employeeLocationId &&
      assignment.subjectMembershipId === subject.membershipId
    )).toBe(true);
    const published = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared,
      expectedScheduleVersion: setup.created.version, idempotencyKey: randomUUID()
    });
    const projected = await projectScheduleAssignments(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      locationLabel: "Synthetic app-publish A", scheduleVersionId: setup.created.scheduleVersionId,
      assignmentIds: published.assignmentIds
    });
    expect(projected).toHaveLength(2);
    expect(projected[0]).toMatchObject({
      subject_membership_id: subject.membershipId,
      grace_before_minutes: 17,
      grace_after_minutes: 43,
      responsibilities: []
    });
    const context = await getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId,
      assignmentId: published.assignmentIds[0] ?? ""
    });
    expect(context).toMatchObject({
      employeeLocationId: subject.employeeLocationId,
      sourceLocationShiftTemplateId: setup.template.locationShiftTemplateId,
      graceBeforeSeconds: 1020,
      graceAfterSeconds: 2580,
      responsibilities: []
    });
  });

  it("fails closed when prepared template, membership resolution, or responsibilities are swapped", async () => {
    const cases = ["template", "membership", "responsibility"] as const;
    for (const kind of cases) {
      const target = await fixture(`app-swap-${kind}`);
      const subject = await employee(target, `app-swap-${kind}-employee`);
      const other = await employee(target, `app-swap-${kind}-other`);
      const setup = await draft(target, subject);
      const prepared = await prepareSchedulePublication(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationA,
        scheduleVersionId: setup.created.scheduleVersionId
      });
      const replacementTemplate = await createLocationShiftTemplate(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationA,
        name: "Different shift", localStartTime: "07:00", localEndTime: "15:00", endDayOffset: 0,
        graceBeforeMinutes: 30, graceAfterMinutes: 60, idempotencyKey: randomUUID()
      });
      const first = prepared.assignments[0];
      if (first === undefined || other.employeeLocationId === undefined) throw new Error("Fixture missing assignment.");
      let tampered: PublishedDraftAssignmentInput & { readonly responsibilities?: readonly string[] } = first;
      if (kind === "template") {
        tampered = { ...first, locationShiftTemplateId: replacementTemplate.locationShiftTemplateId };
      } else if (kind === "membership") {
        tampered = { ...first, employeeLocationId: other.employeeLocationId };
      } else {
        tampered = { ...first, responsibilities: ["operations"] };
      }
      await expect(commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId,
        prepared: { ...prepared, assignments: [tampered, ...prepared.assignments.slice(1)] },
        expectedScheduleVersion: setup.created.version,
        idempotencyKey: randomUUID()
      })).rejects.toMatchObject({ code: "BM422" });
      expect(await listDatedShiftAssignments(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationA,
        fromDate: "2026-09-14", throughDate: "2026-09-20"
      })).toEqual([]);
    }
  });

  it("fails closed when membership is revoked between preparation and publication", async () => {
    const target = await fixture("app-revoke-race");
    const subject = await employee(target, "app-revoke-race-employee");
    const setup = await draft(target, subject);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    await changeMembership(pool, {
      tenantId: target.tenantId, actorUserId: target.owner.userId,
      membershipId: subject.membershipId, role: "employee", status: "revoked",
      expectedVersion: 1, idempotencyKey: randomUUID()
    });
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared,
      expectedScheduleVersion: setup.created.version, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM422" });
    expect(await listDatedShiftAssignments(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20"
    })).toEqual([]);
  });

  it("preserves empty responsibilities, template lineage, and template grace through an override", async () => {
    const target = await fixture("app-override");
    const original = await employee(target, "app-override-original");
    const replacement = await employee(target, "app-override-replacement");
    const setup = await draft(target, original);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    const published = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared,
      expectedScheduleVersion: setup.created.version, idempotencyKey: randomUUID()
    });
    const assignmentId = published.assignmentIds[0] ?? "";
    const overridden = await applyPersistedScheduleOverride(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId, assignmentId,
      expectedScheduleVersion: published.version,
      startsAt: "2026-09-14T11:00:00Z", endsAt: "2026-09-14T19:00:00Z",
      subjectMembershipId: replacement.membershipId,
      notes: "Synthetic coverage change", idempotencyKey: randomUUID()
    });
    const context = await getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId,
      assignmentId: overridden.result.resultingAssignmentId
    });
    expect(context).toMatchObject({
      subjectMembershipId: replacement.membershipId,
      employeeLocationId: replacement.employeeLocationId,
      sourceLocationShiftTemplateId: setup.template.locationShiftTemplateId,
      graceBeforeSeconds: 1020,
      graceAfterSeconds: 2580,
      responsibilities: []
    });
  });

  it("returns the same non-disclosing failure for real foreign and wrong-location IDs", async () => {
    const target = await fixture("app-isolation-target");
    const foreign = await fixture("app-isolation-foreign");
    const subject = await employee(target, "app-isolation-employee");
    const foreignSubject = await employee(foreign, "app-isolation-foreign-employee");
    const setup = await draft(target, subject);
    const foreignSetup = await draft(foreign, foreignSubject);
    for (const [locationId, scheduleVersionId] of [
      [target.locationB, setup.created.scheduleVersionId],
      [target.locationA, foreignSetup.created.scheduleVersionId],
      [foreign.locationA, foreignSetup.created.scheduleVersionId]
    ] as const) {
      await expect(prepareSchedulePublication(pool, {
        sessionId: target.owner.sessionId, locationId, scheduleVersionId
      })).rejects.toBeInstanceOf(SchedulingNotFoundError);
    }
    await expect(listLocationScheduleAssignments(pool, {
      sessionId: target.owner.sessionId, locationId: foreign.locationA,
      locationLabel: "", fromDate: "2026-09-14", throughDate: "2026-09-20"
    })).rejects.toBeInstanceOf(SchedulingNotFoundError);
  });
});
