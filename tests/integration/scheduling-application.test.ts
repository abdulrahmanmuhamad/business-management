import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  changeLocationAssignment,
  changeMembership,
  createDatabasePool,
  createLocationShiftTemplate,
  createScheduleDraftIntent,
  createTenantFoundation,
  delegatePermission,
  getScheduleAssignmentContext,
  listDatedShiftAssignments,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  revokePermission,
  revokeShiftAssignment,
  withTenantTransaction,
  type PublishedDraftAssignmentInput
} from "@bm/database";
import {
  applyPersistedScheduleOverride,
  commitSchedulePublication,
  listLocationScheduleAssignments,
  listLocationScheduleAssignmentsForRange,
  prepareSchedulePublication,
  projectScheduleAssignments,
  reviewPersistedScheduleReplacement,
  SchedulingNotFoundError,
  SchedulingStateConflictError
} from "../../apps/web/lib/scheduling.js";
import { scheduleDatabaseError } from "../../apps/web/lib/scheduling-api.js";

const envFile = resolve(process.cwd(), ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
const migrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
if (migrationDatabaseUrl === undefined) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
const pool = createDatabasePool(testDatabaseUrl);
const inspector = createDatabasePool(migrationDatabaseUrl);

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

async function fixture(label: string, timezone = "America/New_York"): Promise<Fixture> {
  const tenantId = randomUUID(), legalEntityId = randomUUID();
  const locationA = randomUUID(), locationB = randomUUID();
  await createTenantFoundation(pool, {
    tenantId, legalEntityId, locationId: locationA,
    tenantName: `Synthetic ${label} tenant`, legalEntityName: `Synthetic ${label} entity`,
    locationName: `Synthetic ${label} A`, locationType: "gas_station",
    timezone, currency: "USD", currencyPrecision: 2,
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

function shiftIsoDate(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function isoWeekday(value: string): number {
  const weekday = new Date(`${value}T00:00:00Z`).getUTCDay();
  return weekday === 0 ? 7 : weekday;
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

async function manager(target: Fixture, label: string): Promise<Actor & { readonly grantId: string }> {
  const userId = await identity(label);
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectUserId: userId, role: "manager", idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId,
    membershipId, locationId: target.locationA, role: "manager", activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  const grantId = await delegatePermission(pool, {
    tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: membershipId,
    grant: {
      locationId: target.locationA,
      feature: "schedules",
      actions: ["view", "approve"],
      fields: ["*"],
      canDelegate: false
    },
    idempotencyKey: randomUUID()
  });
  return {
    userId, membershipId, employeeLocationId, grantId,
    sessionId: await session(userId, target.tenantId)
  };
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

afterAll(async () => Promise.all([pool.end(), inspector.end()]));

describe("BM-009 application publication bridge", () => {
  it("serializes genuine parallel overrides with one winner and no loser effects", async () => {
    const target = await fixture("app-parallel-override");
    const original = await employee(target, "app-parallel-original");
    const replacementA = await employee(target, "app-parallel-a");
    const replacementB = await employee(target, "app-parallel-b");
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
    const keys = [randomUUID(), randomUUID()];
    const inputs = [replacementA, replacementB].map((replacement, index) => ({
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId,
      assignmentId,
      expectedScheduleVersion: published.version,
      startsAt: index === 0 ? "2026-09-14T11:00:00Z" : "2026-09-14T12:00:00Z",
      endsAt: index === 0 ? "2026-09-14T19:00:00Z" : "2026-09-14T20:00:00Z",
      subjectMembershipId: replacement.membershipId,
      notes: `Parallel proposal ${index + 1}`,
      idempotencyKey: keys[index] ?? ""
    }));
    const outcomes = await Promise.allSettled(inputs.map((input) =>
      applyPersistedScheduleOverride(pool, input)
    ));
    const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const losers = outcomes.filter((outcome) => outcome.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const loserReason: unknown = (losers[0] as PromiseRejectedResult).reason;
    if (!(loserReason instanceof SchedulingStateConflictError)) {
      expect(loserReason).toMatchObject({ code: "BM409" });
    }
    const loserResponse = scheduleDatabaseError(loserReason);
    expect(loserResponse.status).toBe(409);
    expect(await loserResponse.json()).toMatchObject({ code: "STATE_CONFLICT" });
    const winnerIndex = outcomes.findIndex((outcome) => outcome.status === "fulfilled");
    const winningInput = inputs[winnerIndex];
    const losingKey = keys[winnerIndex === 0 ? 1 : 0];
    if (winningInput === undefined || losingKey === undefined) throw new Error("Parallel outcome missing.");
    const winner = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof applyPersistedScheduleOverride>>>).value;
    const replay = await applyPersistedScheduleOverride(pool, winningInput);
    expect(replay.result).toEqual(winner.result);
    await expect(applyPersistedScheduleOverride(pool, {
      ...winningInput, notes: "Changed replay payload"
    })).rejects.toMatchObject({ code: "BM409" });
    const residue = await inspector.query<{
      assignments: number; overrides: number; audits: number; outbox: number;
      winner_commands: number; loser_commands: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1 AND
           (id=$2 OR supersedes_assignment_id=$2)) AS assignments,
         (SELECT count(*)::int FROM bm.schedule_overrides WHERE tenant_id=$1 AND target_assignment_id=$2) AS overrides,
         (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1 AND action='schedule.override.applied'
           AND details->>'target_assignment_id'=$2::text) AS audits,
         (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1 AND event_type='schedule.published.v1'
           AND payload->>'change'='corrected' AND aggregate_id=$3) AS outbox,
         (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1 AND operation='schedule.override.apply'
           AND idempotency_key=$4) AS winner_commands,
         (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1 AND operation='schedule.override.apply'
           AND idempotency_key=$5) AS loser_commands`,
      [target.tenantId, assignmentId, setup.created.scheduleVersionId,
        winningInput.idempotencyKey, losingKey]
    );
    expect(residue.rows[0]).toEqual({
      assignments: 2, overrides: 1, audits: 1, outbox: 1,
      winner_commands: 1, loser_commands: 0
    });
  });

  it("requires explicit, current review before a replacement supersedes an effective dated override", async () => {
    const target = await fixture("app-override-replacement-review");
    const employeeA = await employee(target, "app-override-review-a");
    const employeeB = await employee(target, "app-override-review-b");
    const initial = await draft(target, employeeA);
    const initialPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: initial.created.scheduleVersionId
    });
    const initialPublished = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: initialPrepared,
      expectedScheduleVersion: initial.created.version, idempotencyKey: randomUUID()
    });
    const mondayId = initialPublished.assignmentIds[0] ?? "";
    const overridden = await applyPersistedScheduleOverride(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: initial.created.scheduleVersionId, assignmentId: mondayId,
      expectedScheduleVersion: initialPublished.version,
      startsAt: "2026-09-14T12:00:00Z", endsAt: "2026-09-14T20:00:00Z",
      subjectMembershipId: employeeB.membershipId,
      notes: "Employee B covers the dated shift", idempotencyKey: randomUUID()
    });

    const replacement = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employeeA.membershipId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId,
        weekdays: [1, 3]
      }], idempotencyKey: randomUUID()
    });
    const replacementPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: replacement.scheduleVersionId
    });
    const review = await reviewPersistedScheduleReplacement(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: replacement.scheduleVersionId
    });
    expect(review).toMatchObject({
      publishedScheduleId: initial.created.scheduleVersionId,
      publishedScheduleVersion: overridden.result.scheduleVersion,
      impacts: [{
        overrideId: overridden.result.overrideId,
        localDate: "2026-09-14",
        effectiveSubjectMembershipId: employeeB.membershipId,
        disposition: "superseded",
        historyRetained: true,
        proposedAssignments: [expect.objectContaining({ subjectMembershipId: employeeA.membershipId })]
      }]
    });
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: replacementPrepared,
      expectedScheduleVersion: replacement.version, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: replacementPrepared,
      expectedScheduleVersion: replacement.version,
      reviewReceiptId: null,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });

    // R2-01: R1 accepted Draft A's version/override acknowledgment while
    // publishing materially different Draft B against the same baseline.
    const crossDraft = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employeeB.membershipId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId,
        weekdays: [1]
      }], idempotencyKey: randomUUID()
    });
    const crossDraftPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: crossDraft.scheduleVersionId
    });
    const beforeCrossDraft = await inspector.query<{
      schedules: number; assignments: number; overrides: number; audits: number;
      outbox: number; commands: number;
    }>(`SELECT
      (SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1 AND status='published') AS schedules,
      (SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1) AS assignments,
      (SELECT count(*)::int FROM bm.schedule_overrides WHERE tenant_id=$1) AS overrides,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
      (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1) AS commands`, [target.tenantId]);
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: crossDraftPrepared,
      expectedScheduleVersion: crossDraft.version,
      reviewReceiptId: review.reviewReceiptId,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });
    const afterCrossDraft = await inspector.query(`SELECT
      (SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1 AND status='published') AS schedules,
      (SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1) AS assignments,
      (SELECT count(*)::int FROM bm.schedule_overrides WHERE tenant_id=$1) AS overrides,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
      (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1) AS commands`, [target.tenantId]);
    expect(afterCrossDraft.rows).toEqual(beforeCrossDraft.rows);

    const replacementPublished = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: replacementPrepared,
      expectedScheduleVersion: replacement.version,
      reviewReceiptId: review.reviewReceiptId,
      idempotencyKey: randomUUID()
    });
    const effective = await listLocationScheduleAssignments(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA
    });
    expect(effective.assignments).toHaveLength(2);
    expect(effective.assignments.every((item) => item.subject_membership_id === employeeA.membershipId)).toBe(true);
    const retainedHistory = await inspector.query<{ assignments: number; overrides: number }>(
      `SELECT
         (SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1 AND
           (id=$2 OR id=$3 OR supersedes_assignment_id=$2)) AS assignments,
         (SELECT count(*)::int FROM bm.schedule_overrides WHERE tenant_id=$1 AND id=$4) AS overrides`,
      [target.tenantId, mondayId, overridden.result.resultingAssignmentId, overridden.result.overrideId]
    );
    expect(retainedHistory.rows[0]).toEqual({ assignments: 2, overrides: 1 });

    const staleDraft = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employeeA.membershipId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId,
        weekdays: [1, 3]
      }], idempotencyKey: randomUUID()
    });
    const stalePrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: staleDraft.scheduleVersionId
    });
    const staleReview = await reviewPersistedScheduleReplacement(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: staleDraft.scheduleVersionId
    });
    expect(staleReview.impacts).toHaveLength(0);
    await applyPersistedScheduleOverride(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: replacement.scheduleVersionId,
      assignmentId: replacementPublished.assignmentIds[0] ?? "",
      expectedScheduleVersion: replacementPublished.version,
      startsAt: "2026-09-14T11:30:00Z", endsAt: "2026-09-14T19:30:00Z",
      subjectMembershipId: employeeB.membershipId,
      notes: "Concurrent override invalidates review", idempotencyKey: randomUUID()
    });
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: stalePrepared,
      expectedScheduleVersion: staleDraft.version,
      reviewReceiptId: staleReview.reviewReceiptId, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });

    const outside = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-10-05", throughDate: "2026-10-11", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employeeA.membershipId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId,
        weekdays: [1]
      }], idempotencyKey: randomUUID()
    });
    const outsideReview = await reviewPersistedScheduleReplacement(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: outside.scheduleVersionId
    });
    expect(outsideReview.impacts).toHaveLength(0);
  });

  it("binds publication review evidence to the exact actor, tenant, location, draft, version, and proposal", async () => {
    const target = await fixture("app-review-evidence-matrix");
    const foreign = await fixture("app-review-evidence-foreign");
    const approver = await manager(target, "app-review-evidence-manager");
    const employeeA = await employee(target, "app-review-evidence-a");
    const employeeB = await employee(target, "app-review-evidence-b");
    const locationBEmployee = await employee(target, "app-review-evidence-location-b", target.locationB);
    const foreignEmployee = await employee(foreign, "app-review-evidence-foreign-employee");

    const initial = await draft(target, employeeA);
    const initialPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: initial.created.scheduleVersionId
    });
    const initialPublished = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared: initialPrepared,
      expectedScheduleVersion: initial.created.version,
      idempotencyKey: randomUUID()
    });
    const overridden = await applyPersistedScheduleOverride(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: initial.created.scheduleVersionId,
      assignmentId: initialPublished.assignmentIds[0] ?? "",
      expectedScheduleVersion: initialPublished.version,
      startsAt: "2026-09-14T12:00:00Z",
      endsAt: "2026-09-14T20:00:00Z",
      subjectMembershipId: employeeB.membershipId,
      idempotencyKey: randomUUID()
    });
    const replacement = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      fromDate: "2026-09-14",
      throughDate: "2026-09-20",
      timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: employeeA.membershipId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId,
        weekdays: [1, 3]
      }],
      idempotencyKey: randomUUID()
    });
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: replacement.scheduleVersionId
    });
    const review = await reviewPersistedScheduleReplacement(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: replacement.scheduleVersionId
    });
    expect(review.reviewReceiptId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(Date.parse(review.reviewExpiresAt)).toBeGreaterThan(Date.now());
    expect(review.impacts).toEqual([expect.objectContaining({
      overrideId: overridden.result.overrideId,
      overrideVersion: 1,
      targetAssignmentId: initialPublished.assignmentIds[0],
      targetAssignmentVersion: expect.any(Number),
      effectiveAssignmentId: overridden.result.resultingAssignmentId,
      effectiveAssignmentVersion: expect.any(Number),
      effectiveSubjectMembershipId: employeeB.membershipId,
      proposedAssignments: expect.arrayContaining([expect.objectContaining({
        subjectMembershipId: employeeA.membershipId,
        employeeLocationId: employeeA.employeeLocationId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId
      })]),
      historyRetained: true
    })]);

    const locationBTemplate = await createLocationShiftTemplate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationB,
      name: "Location B reviewed shift",
      localStartTime: "06:00",
      localEndTime: "14:00",
      endDayOffset: 0,
      graceBeforeMinutes: 0,
      graceAfterMinutes: 0,
      idempotencyKey: randomUUID()
    });
    const locationBDraft = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationB,
      fromDate: "2026-09-14",
      throughDate: "2026-09-20",
      timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: locationBEmployee.membershipId,
        locationShiftTemplateId: locationBTemplate.locationShiftTemplateId,
        weekdays: [1]
      }],
      idempotencyKey: randomUUID()
    });
    const locationBPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationB,
      scheduleVersionId: locationBDraft.scheduleVersionId
    });
    const foreignDraft = await draft(foreign, foreignEmployee);
    const foreignPrepared = await prepareSchedulePublication(pool, {
      sessionId: foreign.owner.sessionId,
      locationId: foreign.locationA,
      scheduleVersionId: foreignDraft.created.scheduleVersionId
    });
    const expiredReview = await reviewPersistedScheduleReplacement(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: replacement.scheduleVersionId
    });
    await inspector.query(
      `UPDATE bm.schedule_publication_review_receipts
          SET issued_at = issued_at - interval '1 hour',
              expires_at = statement_timestamp() - interval '1 second'
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, expiredReview.reviewReceiptId]
    );

    const residue = async (tenantId: string) => (await inspector.query<{
      published_schedules: number; assignments: number; overrides: number;
      audits: number; outbox: number; commands: number;
    }>(`SELECT
      (SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1 AND status='published') AS published_schedules,
      (SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1) AS assignments,
      (SELECT count(*)::int FROM bm.schedule_overrides WHERE tenant_id=$1) AS overrides,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox,
      (SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1) AS commands`, [tenantId])).rows[0];
    const beforeTarget = await residue(target.tenantId);
    const beforeForeign = await residue(foreign.tenantId);
    const changedProposal = {
      ...prepared,
      assignments: prepared.assignments.map((assignment, index) => index === 0
        ? { ...assignment, overlapApproved: !assignment.overlapApproved }
        : assignment)
    };
    const denied = [
      commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared,
        expectedScheduleVersion: replacement.version,
        reviewReceiptId: null, idempotencyKey: randomUUID()
      }),
      commitSchedulePublication(pool, {
        sessionId: approver.sessionId, prepared,
        expectedScheduleVersion: replacement.version,
        reviewReceiptId: review.reviewReceiptId, idempotencyKey: randomUUID()
      }),
      commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared: locationBPrepared,
        expectedScheduleVersion: locationBDraft.version,
        reviewReceiptId: review.reviewReceiptId, idempotencyKey: randomUUID()
      }),
      commitSchedulePublication(pool, {
        sessionId: foreign.owner.sessionId, prepared: foreignPrepared,
        expectedScheduleVersion: foreignDraft.created.version,
        reviewReceiptId: review.reviewReceiptId, idempotencyKey: randomUUID()
      }),
      commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared,
        expectedScheduleVersion: replacement.version + 1,
        reviewReceiptId: review.reviewReceiptId, idempotencyKey: randomUUID()
      }),
      commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared: changedProposal,
        expectedScheduleVersion: replacement.version,
        reviewReceiptId: review.reviewReceiptId, idempotencyKey: randomUUID()
      }),
      commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared,
        expectedScheduleVersion: replacement.version,
        reviewReceiptId: randomUUID(), idempotencyKey: randomUUID()
      }),
      commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared,
        expectedScheduleVersion: replacement.version,
        reviewReceiptId: expiredReview.reviewReceiptId, idempotencyKey: randomUUID()
      })
    ];
    const deniedResults = await Promise.allSettled(denied);
    expect(deniedResults).toHaveLength(8);
    expect(deniedResults.every((result) => result.status === "rejected")).toBe(true);
    expect(deniedResults.every((result) => (result as PromiseRejectedResult).reason?.code === "BM409" ||
      (result as PromiseRejectedResult).reason instanceof SchedulingNotFoundError)).toBe(true);
    expect(await residue(target.tenantId)).toEqual(beforeTarget);
    expect(await residue(foreign.tenantId)).toEqual(beforeForeign);

    const equivalentPrepared = { ...prepared, assignments: [...prepared.assignments].reverse() };
    const publicationKey = randomUUID();
    const published = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared: equivalentPrepared,
      expectedScheduleVersion: replacement.version,
      reviewReceiptId: review.reviewReceiptId,
      idempotencyKey: publicationKey
    });
    const replay = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared,
      expectedScheduleVersion: replacement.version,
      reviewReceiptId: review.reviewReceiptId,
      idempotencyKey: publicationKey
    });
    expect(replay).toEqual(published);
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared,
      expectedScheduleVersion: replacement.version,
      reviewReceiptId: randomUUID(),
      idempotencyKey: publicationKey
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared: changedProposal,
      expectedScheduleVersion: replacement.version,
      reviewReceiptId: review.reviewReceiptId,
      idempotencyKey: publicationKey
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared,
      expectedScheduleVersion: replacement.version,
      reviewReceiptId: review.reviewReceiptId,
      idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });
  });

  it("reauthorizes a reviewed publication replay after manager authority is revoked", async () => {
    const target = await fixture("app-reviewed-publication-reauthorize");
    const approver = await manager(target, "app-reviewed-publication-reauthorize-manager");
    const subject = await employee(target, "app-reviewed-publication-reauthorize-employee");
    const setup = await draft(target, subject);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: approver.sessionId,
      locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    const review = await reviewPersistedScheduleReplacement(pool, {
      sessionId: approver.sessionId,
      locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    const input = {
      sessionId: approver.sessionId,
      prepared,
      expectedScheduleVersion: setup.created.version,
      reviewReceiptId: review.reviewReceiptId,
      idempotencyKey: randomUUID()
    } as const;
    await commitSchedulePublication(pool, input);
    await revokePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      grantId: approver.grantId,
      expectedVersion: 1,
      idempotencyKey: randomUUID()
    });
    const beforeDeniedReplay = (await inspector.query(`SELECT jsonb_build_object(
      'schedules',(SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1),
      'assignments',(SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1),
      'audits',(SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1),
      'outbox',(SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1),
      'commands',(SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1)
    ) AS value`, [target.tenantId])).rows[0]?.value;
    await expect(commitSchedulePublication(pool, input)).rejects.toMatchObject({ code: "42501" });
    expect((await inspector.query(`SELECT jsonb_build_object(
      'schedules',(SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1),
      'assignments',(SELECT count(*)::int FROM bm.shift_assignments WHERE tenant_id=$1),
      'audits',(SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1),
      'outbox',(SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1),
      'commands',(SELECT count(*)::int FROM bm.idempotency_records WHERE tenant_id=$1)
    ) AS value`, [target.tenantId])).rows[0]?.value).toEqual(beforeDeniedReplay);
  });

  it("rejects publication when a genuinely concurrent override wins the aggregate lock", async () => {
    const target = await fixture("app-review-concurrent-override");
    const original = await employee(target, "app-review-concurrent-override-original");
    const replacement = await employee(target, "app-review-concurrent-override-replacement");
    const initial = await draft(target, original);
    const initialPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: initial.created.scheduleVersionId
    });
    const initialPublished = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: initialPrepared,
      expectedScheduleVersion: initial.created.version, idempotencyKey: randomUUID()
    });
    const next = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: original.membershipId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId,
        weekdays: [1, 3]
      }],
      idempotencyKey: randomUUID()
    });
    const nextPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: next.scheduleVersionId
    });
    const review = await reviewPersistedScheduleReplacement(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: next.scheduleVersionId
    });
    const blocker = await inspector.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(
        "SELECT 1 FROM bm.schedule_versions WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
        [target.tenantId, initial.created.scheduleVersionId]
      );
      const override = applyPersistedScheduleOverride(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationA,
        scheduleVersionId: initial.created.scheduleVersionId,
        assignmentId: initialPublished.assignmentIds[0] ?? "",
        expectedScheduleVersion: initialPublished.version,
        startsAt: "2026-09-14T12:00:00Z", endsAt: "2026-09-14T20:00:00Z",
        subjectMembershipId: replacement.membershipId,
        idempotencyKey: randomUUID()
      });
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      const publication = commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared: nextPrepared,
        expectedScheduleVersion: next.version, reviewReceiptId: review.reviewReceiptId,
        idempotencyKey: randomUUID()
      });
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
      await blocker.query("COMMIT");
      const [overrideResult, publicationResult] = await Promise.allSettled([override, publication]);
      expect(overrideResult.status).toBe("fulfilled");
      expect(publicationResult.status).toBe("rejected");
      expect((publicationResult as PromiseRejectedResult).reason).toMatchObject({ code: "BM409" });
      expect((await inspector.query(`SELECT
        (SELECT count(*)::int FROM bm.schedule_versions
          WHERE tenant_id=$1 AND status='published') AS published,
        (SELECT status FROM bm.schedule_versions WHERE tenant_id=$1 AND id=$2) AS reviewed_draft_status,
        (SELECT count(*)::int FROM bm.schedule_overrides WHERE tenant_id=$1) AS overrides`,
      [target.tenantId, next.scheduleVersionId])).rows[0]).toEqual({
        published: 1, reviewed_draft_status: "draft", overrides: 1
      });
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
    }
  });

  it("serializes genuinely concurrent reviewed publications with one winner and no duplicate effects", async () => {
    const target = await fixture("app-review-concurrent-publication");
    const subject = await employee(target, "app-review-concurrent-publication-employee");
    const initial = await draft(target, subject);
    const initialPrepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: initial.created.scheduleVersionId
    });
    await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared: initialPrepared,
      expectedScheduleVersion: initial.created.version, idempotencyKey: randomUUID()
    });
    const drafts = await Promise.all([1, 2].map((weekday) => createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      fromDate: "2026-09-14", throughDate: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subjectMembershipId: subject.membershipId,
        locationShiftTemplateId: initial.template.locationShiftTemplateId,
        weekdays: [weekday]
      }],
      idempotencyKey: randomUUID()
    })));
    const prepared = await Promise.all(drafts.map((created) => prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: created.scheduleVersionId
    })));
    const reviews = await Promise.all(drafts.map((created) => reviewPersistedScheduleReplacement(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: created.scheduleVersionId
    })));
    const before = (await inspector.query<{ audits: number; outbox: number }>(`SELECT
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox`, [target.tenantId])).rows[0];
    const outcomes = await Promise.allSettled(drafts.map((created, index) => {
      const preparedDraft = prepared[index], review = reviews[index];
      if (preparedDraft === undefined || review === undefined) throw new Error("Concurrent publication fixture missing.");
      return commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId,
        prepared: preparedDraft,
        expectedScheduleVersion: created.version,
        reviewReceiptId: review.reviewReceiptId,
        idempotencyKey: randomUUID()
      });
    }));
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
    expect((outcomes.find((outcome) => outcome.status === "rejected") as PromiseRejectedResult).reason)
      .toMatchObject({ code: "BM409" });
    const after = (await inspector.query<{ published: number; audits: number; outbox: number }>(`SELECT
      (SELECT count(*)::int FROM bm.schedule_versions WHERE tenant_id=$1 AND status='published') AS published,
      (SELECT count(*)::int FROM bm.audit_events WHERE tenant_id=$1) AS audits,
      (SELECT count(*)::int FROM bm.outbox_events WHERE tenant_id=$1) AS outbox`, [target.tenantId])).rows[0];
    expect(after?.published).toBe(1);
    expect(after?.audits).toBe((before?.audits ?? 0) + 1);
    expect(after?.outbox).toBe((before?.outbox ?? 0) + 1);
  });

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
    const overrideKey = randomUUID();
    const input = {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId, assignmentId,
      expectedScheduleVersion: published.version,
      startsAt: "2026-09-14T11:00:00Z", endsAt: "2026-09-14T19:00:00Z",
      subjectMembershipId: replacement.membershipId,
      notes: "Synthetic coverage change", idempotencyKey: overrideKey
    } as const;
    const overridden = await applyPersistedScheduleOverride(pool, input);
    const replayed = await applyPersistedScheduleOverride(pool, input);
    expect(replayed.result).toEqual(overridden.result);
    await expect(applyPersistedScheduleOverride(pool, {
      ...input, startsAt: "2026-09-14T10:00:00Z"
    })).rejects.toBeInstanceOf(SchedulingStateConflictError);
    await expect(applyPersistedScheduleOverride(pool, {
      ...input, endsAt: "2026-09-14T20:00:00Z"
    })).rejects.toBeInstanceOf(SchedulingStateConflictError);
    await expect(applyPersistedScheduleOverride(pool, {
      ...input, subjectMembershipId: original.membershipId
    })).rejects.toBeInstanceOf(SchedulingStateConflictError);
    await expect(applyPersistedScheduleOverride(pool, {
      ...input, notes: "Changed public reason"
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(applyPersistedScheduleOverride(pool, {
      ...input, expectedScheduleVersion: published.version + 1
    })).rejects.toMatchObject({ code: "BM409" });
    await expect(applyPersistedScheduleOverride(pool, {
      ...input, idempotencyKey: randomUUID()
    })).rejects.toMatchObject({ code: "BM409" });
    const history = await listDatedShiftAssignments(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      fromDate: "2026-09-14",
      throughDate: "2026-09-20",
      includeHistory: true
    });
    expect(history?.filter((assignment) => assignment.assignmentId === assignmentId ||
      assignment.supersedesAssignmentId === assignmentId)).toHaveLength(2);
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
    const residue = await inspector.query<{
      assignments: number; overrides: number; audits: number; outbox: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM bm.shift_assignments
           WHERE tenant_id = $1 AND (id = $2 OR supersedes_assignment_id = $2)) AS assignments,
         (SELECT count(*)::int FROM bm.schedule_overrides
           WHERE tenant_id = $1 AND target_assignment_id = $2) AS overrides,
         (SELECT count(*)::int FROM bm.audit_events
           WHERE tenant_id = $1 AND action = 'schedule.override.applied'
             AND details->>'target_assignment_id' = $2::text) AS audits,
         (SELECT count(*)::int FROM bm.outbox_events
           WHERE tenant_id = $1 AND event_type = 'schedule.published.v1'
             AND payload->>'change' = 'corrected'
             AND aggregate_id = $3) AS outbox`,
      [target.tenantId, assignmentId, setup.created.scheduleVersionId]
    );
    expect(residue.rows[0]).toEqual({ assignments: 2, overrides: 1, audits: 1, outbox: 1 });
  });

  it.each(["membership", "employee-location"] as const)(
    "replays from retained lineage after replacement %s inactivation",
    async (revocation) => {
      const target = await fixture(`app-replay-${revocation}`);
      const original = await employee(target, `app-replay-${revocation}-original`);
      const replacement = await employee(target, `app-replay-${revocation}-replacement`);
      const setup = await draft(target, original);
      const prepared = await prepareSchedulePublication(pool, {
        sessionId: target.owner.sessionId, locationId: target.locationA,
        scheduleVersionId: setup.created.scheduleVersionId
      });
      const published = await commitSchedulePublication(pool, {
        sessionId: target.owner.sessionId, prepared,
        expectedScheduleVersion: setup.created.version, idempotencyKey: randomUUID()
      });
      const input = {
        sessionId: target.owner.sessionId, locationId: target.locationA,
        scheduleVersionId: setup.created.scheduleVersionId,
        assignmentId: published.assignmentIds[0] ?? "",
        expectedScheduleVersion: published.version,
        startsAt: "2026-09-14T07:00:00-04:00",
        endsAt: "2026-09-14T15:00:00-04:00",
        subjectMembershipId: replacement.membershipId,
        notes: "Retained replay",
        idempotencyKey: randomUUID()
      } as const;
      const first = await applyPersistedScheduleOverride(pool, input);
      if (revocation === "membership") {
        await changeMembership(pool, {
          tenantId: target.tenantId, actorUserId: target.owner.userId,
          membershipId: replacement.membershipId, role: "employee", status: "revoked",
          expectedVersion: 1, idempotencyKey: randomUUID()
        });
      } else {
        await changeLocationAssignment(pool, {
          tenantId: target.tenantId, actorUserId: target.owner.userId,
          assignmentId: replacement.employeeLocationId ?? "", role: "employee", status: "inactive",
          activeFrom: "2020-01-01", expectedVersion: 1, idempotencyKey: randomUUID()
        });
      }
      const replay = await applyPersistedScheduleOverride(pool, input);
      expect(replay.result).toEqual(first.result);
      const counts = await inspector.query<{ assignments: number; overrides: number; audits: number }>(
        `SELECT
           (SELECT count(*)::int FROM bm.shift_assignments
             WHERE tenant_id = $1 AND (id = $2 OR supersedes_assignment_id = $2)) AS assignments,
           (SELECT count(*)::int FROM bm.schedule_overrides
             WHERE tenant_id = $1 AND target_assignment_id = $2) AS overrides,
           (SELECT count(*)::int FROM bm.audit_events
             WHERE tenant_id = $1 AND action = 'schedule.override.applied'
               AND details->>'target_assignment_id' = $2::text) AS audits`,
        [target.tenantId, input.assignmentId]
      );
      expect(counts.rows[0]).toEqual({ assignments: 2, overrides: 1, audits: 1 });
    }
  );

  it("canonicalizes equivalent offsets and preserves microseconds through retained replay", async () => {
    const target = await fixture("app-replay-fractional");
    const original = await employee(target, "app-replay-fractional-original");
    const replacement = await employee(target, "app-replay-fractional-replacement");
    const setup = await draft(target, original);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    const published = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared,
      expectedScheduleVersion: setup.created.version, idempotencyKey: randomUUID()
    });
    const key = randomUUID();
    const base = {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId,
      assignmentId: published.assignmentIds[0] ?? "",
      expectedScheduleVersion: published.version,
      subjectMembershipId: replacement.membershipId,
      idempotencyKey: key
    } as const;
    const first = await applyPersistedScheduleOverride(pool, {
      ...base,
      startsAt: "2026-09-14T07:00:00.123456-04:00",
      endsAt: "2026-09-14T15:00:00.654321-04:00"
    });
    const replay = await applyPersistedScheduleOverride(pool, {
      ...base,
      startsAt: "2026-09-14T11:00:00.123456+00:00",
      endsAt: "2026-09-14T19:00:00.654321Z"
    });
    expect(replay.result).toEqual(first.result);
    const retained = await getScheduleAssignmentContext(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId,
      assignmentId: first.result.resultingAssignmentId
    });
    expect(retained).toMatchObject({
      localStartAt: "2026-09-14T07:00:00.123456",
      localEndAt: "2026-09-14T15:00:00.654321",
      resolvedStartAt: "2026-09-14T11:00:00.123456+00:00",
      resolvedEndAt: "2026-09-14T19:00:00.654321+00:00"
    });
  });

  it("replays the original command after the resulting assignment is superseded again", async () => {
    const target = await fixture("app-replay-lineage");
    const original = await employee(target, "app-replay-lineage-a");
    const middle = await employee(target, "app-replay-lineage-b");
    const final = await employee(target, "app-replay-lineage-c");
    const setup = await draft(target, original);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    const published = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared,
      expectedScheduleVersion: setup.created.version, idempotencyKey: randomUUID()
    });
    const firstInput = {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId,
      assignmentId: published.assignmentIds[0] ?? "",
      expectedScheduleVersion: published.version,
      startsAt: "2026-09-14T11:00:00Z", endsAt: "2026-09-14T19:00:00Z",
      subjectMembershipId: middle.membershipId, idempotencyKey: randomUUID()
    } as const;
    const first = await applyPersistedScheduleOverride(pool, firstInput);
    await applyPersistedScheduleOverride(pool, {
      ...firstInput,
      assignmentId: first.result.resultingAssignmentId,
      expectedScheduleVersion: first.result.scheduleVersion,
      startsAt: "2026-09-14T12:00:00Z", endsAt: "2026-09-14T20:00:00Z",
      subjectMembershipId: final.membershipId,
      idempotencyKey: randomUUID()
    });
    const replay = await applyPersistedScheduleOverride(pool, firstInput);
    expect(replay.result).toEqual(first.result);
  });

  it("rejects a revoked target without manufacturing replay lineage", async () => {
    const target = await fixture("app-revoked-target");
    const subject = await employee(target, "app-revoked-target-employee");
    const setup = await draft(target, subject);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    const published = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId, prepared,
      expectedScheduleVersion: setup.created.version, idempotencyKey: randomUUID()
    });
    const assignmentId = published.assignmentIds[0] ?? "";
    const revoked = await revokeShiftAssignment(pool, {
      sessionId: target.owner.sessionId, assignmentId,
      expectedAssignmentVersion: 1, expectedScheduleVersion: published.version,
      reason: "Synthetic revocation", idempotencyKey: randomUUID()
    });
    await expect(applyPersistedScheduleOverride(pool, {
      sessionId: target.owner.sessionId, locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId, assignmentId,
      expectedScheduleVersion: revoked.scheduleVersion,
      startsAt: "2026-09-14T11:00:00Z", endsAt: "2026-09-14T19:00:00Z",
      subjectMembershipId: subject.membershipId, idempotencyKey: randomUUID()
    })).rejects.toBeInstanceOf(SchedulingStateConflictError);
  });

  it("reauthorizes an identical override retry after current manager authority is revoked", async () => {
    const target = await fixture("app-override-reauthorize");
    const approver = await manager(target, "app-override-reauthorize-manager");
    const subject = await employee(target, "app-override-reauthorize-employee");
    const setup = await draft(target, subject);
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId
    });
    const published = await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared,
      expectedScheduleVersion: setup.created.version,
      idempotencyKey: randomUUID()
    });
    const input = {
      sessionId: approver.sessionId,
      locationId: target.locationA,
      scheduleVersionId: setup.created.scheduleVersionId,
      assignmentId: published.assignmentIds[0] ?? "",
      expectedScheduleVersion: published.version,
      startsAt: "2026-09-14T11:00:00Z",
      endsAt: "2026-09-14T19:00:00Z",
      subjectMembershipId: subject.membershipId,
      idempotencyKey: randomUUID()
    } as const;
    await applyPersistedScheduleOverride(pool, input);
    expect((await listLocationScheduleAssignments(pool, {
      sessionId: approver.sessionId,
      locationId: target.locationA
    })).assignments).not.toHaveLength(0);
    await revokePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      grantId: approver.grantId,
      expectedVersion: 1,
      idempotencyKey: randomUUID()
    });
    await expect(applyPersistedScheduleOverride(pool, input)).rejects.toBeInstanceOf(SchedulingNotFoundError);
    await expect(listLocationScheduleAssignments(pool, {
      sessionId: approver.sessionId,
      locationId: target.locationA
    })).rejects.toBeInstanceOf(SchedulingNotFoundError);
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
    await expect(listLocationScheduleAssignmentsForRange(pool, {
      sessionId: target.owner.sessionId, locationId: foreign.locationA,
      locationLabel: "", fromDate: "2026-09-14", throughDate: "2026-09-20"
    })).rejects.toBeInstanceOf(SchedulingNotFoundError);
  });

  it("lists the complete current projection beyond the rejected UTC window in a far-ahead timezone", async () => {
    const target = await fixture("app-complete-list", "Pacific/Kiritimati");
    const subject = await employee(target, "app-complete-list-employee");
    const today = new Date().toISOString().slice(0, 10);
    const fromDate = shiftIsoDate(today, -30);
    const throughDate = shiftIsoDate(today, 400);
    const template = await createLocationShiftTemplate(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      name: "Weekly complete-list shift",
      localStartTime: "06:00",
      localEndTime: "14:00",
      endDayOffset: 0,
      graceBeforeMinutes: 30,
      graceAfterMinutes: 60,
      idempotencyKey: randomUUID()
    });
    const created = await createScheduleDraftIntent(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      fromDate,
      throughDate,
      timezone: "Pacific/Kiritimati",
      assignments: [{
        subjectMembershipId: subject.membershipId,
        locationShiftTemplateId: template.locationShiftTemplateId,
        weekdays: [isoWeekday(fromDate)]
      }],
      idempotencyKey: randomUUID()
    });
    const prepared = await prepareSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA,
      scheduleVersionId: created.scheduleVersionId
    });
    await commitSchedulePublication(pool, {
      sessionId: target.owner.sessionId,
      prepared,
      expectedScheduleVersion: created.version,
      idempotencyKey: randomUUID()
    });
    const assignments = await listLocationScheduleAssignments(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationA
    });
    expect(assignments.assignments.some((assignment) => assignment.local_date === fromDate)).toBe(true);
    expect(assignments.assignments.some((assignment) =>
      assignment.local_date > shiftIsoDate(today, 365))).toBe(true);
    expect(assignments.assignments.every((assignment) => assignment.state === "published" &&
      assignment.timezone === "Pacific/Kiritimati")).toBe(true);
  });
});
