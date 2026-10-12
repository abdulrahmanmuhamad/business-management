import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createScheduleVersion,
  createTemporaryCoverageGrantForSubject,
  createTenantFoundation,
  delegatePermission,
  listTemporaryCoverageGrants,
  provisionIdentity,
  provisionTenantPrimaryOwner,
  publishScheduleVersion,
  revokeTemporaryCoverageGrantForSubject,
  type PublishedAssignmentInput
} from "@bm/database";
import {
  evaluateWorkforceLiveAccess,
  evaluateWorkforceWorkCoverage,
  listWorkforcePersonalSchedulePage,
  listWorkforcePersonalCoveragePage,
  projectTemporaryCoverage,
  projectPersonalScheduleAssignment
} from "../../apps/web/lib/workforce-access.js";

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
  readonly locationId: string;
  readonly owner: Actor;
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

async function fixture(label: string): Promise<Fixture> {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  await createTenantFoundation(pool, {
    tenantId,
    tenantName: `Synthetic ${label} tenant`,
    legalEntityId,
    legalEntityName: `Synthetic ${label} entity`,
    locationId,
    locationName: `Synthetic ${label} location`,
    locationType: "gas_station",
    timezone: "UTC",
    currency: "USD",
    currencyPrecision: 2,
    pncWindowCutoff: "22:00:00",
    businessDayCutoff: "04:00:00"
  });
  const userId = await provisionIdentity(pool, {
    email: `${label}-owner-${randomUUID()}@example.test`,
    name: `Synthetic ${label} owner`,
    emailVerified: true
  });
  const membershipId = await provisionTenantPrimaryOwner(pool, tenantId, userId);
  return {
    tenantId,
    locationId,
    owner: { userId, membershipId, sessionId: await session(userId, tenantId) }
  };
}

async function employee(target: Fixture, label: string): Promise<Actor> {
  const userId = await provisionIdentity(pool, {
    email: `${label}-${randomUUID()}@example.test`,
    name: `Synthetic ${label}`,
    emailVerified: true
  });
  const membershipId = await addTenantMembership(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    subjectUserId: userId,
    role: "employee",
    idempotencyKey: randomUUID()
  });
  const employeeLocationId = await assignLocation(pool, {
    tenantId: target.tenantId,
    actorUserId: target.owner.userId,
    membershipId,
    locationId: target.locationId,
    role: "employee",
    activeFrom: "2020-01-01",
    idempotencyKey: randomUUID()
  });
  return {
    userId,
    membershipId,
    employeeLocationId,
    sessionId: await session(userId, target.tenantId)
  };
}

function withoutZone(instant: string): string {
  return instant.replace(/\.\d{3}Z$/u, "");
}

function addMinutes(instant: Date, minutes: number): string {
  return new Date(instant.getTime() + minutes * 60_000).toISOString();
}

function nextWholeMinute(): Date {
  return new Date(Math.ceil(Date.now() / 60_000) * 60_000);
}

async function publish(
  target: Fixture,
  input: PublishedAssignmentInput
): Promise<{ readonly assignmentId: string; readonly start: string; readonly end: string }> {
  const draft = await createScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    locationId: target.locationId,
    label: "BM-010 Workforce application integration",
    idempotencyKey: randomUUID()
  });
  const result = await publishScheduleVersion(pool, {
    sessionId: target.owner.sessionId,
    scheduleVersionId: draft.scheduleVersionId,
    expectedScheduleVersion: draft.version,
    assignments: [input],
    idempotencyKey: randomUUID()
  });
  const assignmentId = result.assignmentIds[0];
  if (assignmentId === undefined) throw new Error("Published assignment missing.");
  return { assignmentId, start: input.resolvedStartAt, end: input.resolvedEndAt };
}

beforeAll(async () => {
  expect((await inspector.query<{ server_version: string }>("SHOW server_version"))
    .rows[0]?.server_version).toContain("18.6");
});

afterAll(async () => {
  await Promise.all([pool.end(), inspector.end()]);
});

describe("BM-010 Workforce application adapters on real PostgreSQL", () => {
  it("keeps grace-based live access separate from full-containment work authority", async () => {
    const target = await fixture("adapter-grace");
    const worker = await employee(target, "adapter-grace-worker");
    if (worker.employeeLocationId === undefined) throw new Error("Employee location missing.");
    await delegatePermission(pool, {
      tenantId: target.tenantId,
      actorUserId: target.owner.userId,
      subjectMembershipId: worker.membershipId,
      grant: {
        locationId: target.locationId,
        feature: "schedules",
        actions: ["view", "create"],
        fields: ["amount", "time_log"],
        canDelegate: false
      },
      idempotencyKey: randomUUID()
    });
    const now = nextWholeMinute();
    const start = addMinutes(now, 10);
    const end = addMinutes(now, 70);
    await publish(target, {
      employeeLocationId: worker.employeeLocationId,
      localDate: start.slice(0, 10),
      localStartAt: withoutZone(start),
      localEndAt: withoutZone(end),
      resolvedStartAt: start,
      resolvedEndAt: end,
      startUtcOffsetSeconds: 0,
      endUtcOffsetSeconds: 0,
      responsibilities: ["operations"],
      overlapApproved: false
    });

    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "create", fields: ["amount"] }
    })).resolves.toMatchObject({ allowed: true, authority: "published_assignment" });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "settings", fields: ["amount"] }
    })).resolves.toMatchObject({ allowed: false });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "create", fields: ["payroll_amount"] }
    })).resolves.toMatchObject({ allowed: false });

    await expect(evaluateWorkforceWorkCoverage(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      workStartAt: addMinutes(now, 1),
      workEndAt: addMinutes(now, 5),
      policy: { action: "create", fields: ["time_log"] }
    })).resolves.toMatchObject({ covered: false });
    await expect(evaluateWorkforceWorkCoverage(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      workStartAt: addMinutes(now, 20),
      workEndAt: addMinutes(now, 30),
      policy: { action: "create", fields: ["time_log"] }
    })).resolves.toMatchObject({ covered: true, authority: "published_assignment" });
  });

  it("preserves self-only schedule history after relationship expiry without live/work authority", async () => {
    const target = await fixture("adapter-history");
    const worker = await employee(target, "adapter-history-worker");
    const coworker = await employee(target, "adapter-history-coworker");
    if (worker.employeeLocationId === undefined || coworker.employeeLocationId === undefined) {
      throw new Error("Employee locations missing.");
    }
    const now = nextWholeMinute();
    const start = addMinutes(now, 10);
    const end = addMinutes(now, 70);
    const own = await publish(target, {
      employeeLocationId: worker.employeeLocationId,
      localDate: start.slice(0, 10),
      localStartAt: withoutZone(start),
      localEndAt: withoutZone(end),
      resolvedStartAt: start,
      resolvedEndAt: end,
      startUtcOffsetSeconds: 0,
      endUtcOffsetSeconds: 0,
      responsibilities: [],
      overlapApproved: false
    });
    await inspector.query(
      `UPDATE bm.employee_location_assignments
          SET status='inactive',version=version+1,updated_at=transaction_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [target.tenantId, worker.employeeLocationId]
    );

    const page = await listWorkforcePersonalSchedulePage(pool, {
      sessionId: worker.sessionId,
      limit: 100
    });
    expect(page?.items.some((item) => item.assignmentId === own.assignmentId)).toBe(true);
    expect(page?.items.every((item) => item.subjectMembershipId === worker.membershipId)).toBe(true);
    expect(page?.items.some((item) => item.subjectMembershipId === coworker.membershipId)).toBe(false);
    expect(page?.items.map(projectPersonalScheduleAssignment)[0]).not.toHaveProperty("employeeLocationId");
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: [] }
    })).resolves.toMatchObject({ allowed: false });
    await expect(evaluateWorkforceWorkCoverage(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      workStartAt: addMinutes(now, 20),
      workEndAt: addMinutes(now, 30),
      policy: { action: "create", fields: ["time_log"] }
    })).resolves.toMatchObject({ covered: false });
  });

  it("applies temporary coverage scope and revocation on the next live decision", async () => {
    const target = await fixture("adapter-coverage");
    const worker = await employee(target, "adapter-coverage-worker");
    const coworker = await employee(target, "adapter-coverage-coworker");
    const now = new Date();
    const grant = await createTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      subjectMembershipId: worker.membershipId,
      startsAt: addMinutes(now, -5),
      endsAt: addMinutes(now, 30),
      actions: ["view"],
      fields: ["notes"],
      idempotencyKey: randomUUID()
    });
    const management = await listTemporaryCoverageGrants(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      status: "active",
      limit: 10
    });
    expect(management?.items).toHaveLength(1);
    expect(management?.items[0]).toMatchObject({
      temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
      subjectMembershipId: worker.membershipId,
      employeeLabel: "Synthetic adapter-coverage-worker",
      locationId: target.locationId,
      status: "active",
      canRevoke: true,
      responsibilityAuthority: "descriptive_labels_only"
    });
    expect(await listTemporaryCoverageGrants(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      status: "all",
      limit: 10
    })).toBeNull();
    if (worker.employeeLocationId === undefined || coworker.employeeLocationId === undefined) {
      throw new Error("Coverage planner assignments missing.");
    }
    type CoveragePlanNode = Record<string, unknown> & { Plans?: CoveragePlanNode[] };
    const flattenPlan = (node: CoveragePlanNode): CoveragePlanNode[] =>
      [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
    const explainCoverage = async (cursor: string | null) => {
      const result = await inspector.query<{ "QUERY PLAN": [{ Plan: CoveragePlanNode }] }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT coverage.id
           FROM bm.temporary_coverage_grants AS coverage
          WHERE coverage.tenant_id=$1 AND coverage.subject_membership_id=$2
            AND ($3::uuid IS NULL OR coverage.id>$3)
          ORDER BY coverage.id LIMIT 38`,
        [target.tenantId, worker.membershipId, cursor]
      );
      const plan = result.rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
      if (plan === undefined) throw new Error("Coverage query plan missing.");
      return plan;
    };
    const summarizeCoveragePlan = (plan: CoveragePlanNode) => {
      const nodes = flattenPlan(plan);
      return {
        nodes: [...new Set(nodes.map((node) => String(node["Node Type"])))],
        indexes: [...new Set(nodes.map((node) => String(node["Index Name"] ?? "")).filter(Boolean))],
        root_rows: Number(plan["Actual Rows"] ?? 0),
        maximum_node_rows: Math.max(...nodes.map((node) => Number(node["Actual Rows"] ?? 0))),
        loops: nodes.reduce((sum, node) => sum + Number(node["Actual Loops"] ?? 0), 0),
        rows_removed: nodes.reduce((sum, node) => sum + Number(node["Rows Removed by Filter"] ?? 0), 0),
        shared_buffers: Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0),
        sort_input_rows: nodes.filter((node) => node["Node Type"] === "Sort")
          .reduce((sum, node) => sum + Number(node["Actual Rows"] ?? 0), 0)
      };
    };
    const beforeGrowthPlan = await explainCoverage(null);
    const historicalAssignments = [randomUUID(), randomUUID()];
    await inspector.query(
      `INSERT INTO bm.employee_location_assignments
         (tenant_id,id,employee_membership_id,location_id,status,location_role,active_from,active_until)
       VALUES($1,$2,$3,$4,'inactive','employee','2016-01-01','2016-12-31'),
             ($1,$5,$3,$4,'inactive','employee','2017-01-01','2017-12-31')`,
      [target.tenantId, historicalAssignments[0], worker.membershipId, target.locationId,
        historicalAssignments[1]]
    );
    await inspector.query(
      `INSERT INTO bm.temporary_coverage_grants
         (tenant_id,id,location_id,employee_location_assignment_id,starts_at,ends_at,
          allowed_actions,allowed_responsibilities,reason,approved_by_actor_id)
       SELECT $1,gen_random_uuid(),$2,$3,
              '2025-01-01T00:00:00Z'::timestamptz + make_interval(mins=>series),
              '2025-01-01T00:30:00Z'::timestamptz + make_interval(mins=>series),
              ARRAY['view']::text[],ARRAY['operations.*']::text[],
              'unrelated planner population',$4
         FROM generate_series(1,5005) AS series`,
      [target.tenantId, target.locationId, coworker.employeeLocationId, target.owner.userId]
    );
    for (const [index, assignmentId] of [worker.employeeLocationId, ...historicalAssignments].entries()) {
      await inspector.query(
        `INSERT INTO bm.temporary_coverage_grants
           (tenant_id,id,location_id,employee_location_assignment_id,starts_at,ends_at,
            allowed_actions,allowed_responsibilities,reason,approved_by_actor_id)
         SELECT $1,gen_random_uuid(),$2,$3,
                '2027-01-01T00:00:00Z'::timestamptz + make_interval(mins=>series+$4),
                '2027-01-01T00:30:00Z'::timestamptz + make_interval(mins=>series+$4),
                ARRAY['view']::text[],ARRAY['operations.*']::text[],
                'selected-subject planner history',$5
           FROM generate_series(1,100) AS series`,
        [target.tenantId, target.locationId, assignmentId, index * 100, target.owner.userId]
      );
    }
    await inspector.query("ANALYZE bm.temporary_coverage_grants");
    const selectedIds = (await inspector.query<{ id: string }>(
      `SELECT id FROM bm.temporary_coverage_grants
        WHERE tenant_id=$1 AND subject_membership_id=$2 ORDER BY id`,
      [target.tenantId, worker.membershipId]
    )).rows.map((row) => row.id);
    expect(selectedIds).toHaveLength(301);
    const traversed: string[] = [];
    let afterId: string | undefined;
    do {
      const page = await listWorkforcePersonalCoveragePage(pool, {
        sessionId: worker.sessionId, limit: 37, ...(afterId === undefined ? {} : { afterId })
      });
      if (page === null) throw new Error("Personal coverage page missing.");
      traversed.push(...page.items.map((item) => item.temporaryCoverageGrantId));
      afterId = page.hasMore ? page.items.at(-1)?.temporaryCoverageGrantId : undefined;
    } while (afterId !== undefined);
    expect(traversed).toEqual(selectedIds);
    expect(new Set(traversed).size).toBe(traversed.length);

    {
      const firstPlan = await explainCoverage(null);
      const laterPlan = await explainCoverage(selectedIds[149] ?? null);
      for (const plan of [firstPlan, laterPlan]) {
        const serialized = JSON.stringify(plan);
        expect(serialized).toContain("temporary_coverage_subject_list_idx");
        expect(serialized).not.toContain('"Node Type":"Seq Scan"');
        expect(serialized).not.toContain('"Node Type":"Sort"');
        expect(Number(plan["Actual Rows"])).toBe(38);
        expect(Number(plan["Shared Read Blocks"] ?? 0) +
          Number(plan["Shared Hit Blocks"] ?? 0)).toBeLessThan(100);
      }
      console.info("P1-GAP-02 temporary coverage query plans", JSON.stringify({
        before_growth: summarizeCoveragePlan(beforeGrowthPlan),
        after_5005_unrelated_first_page: summarizeCoveragePlan(firstPlan),
        after_5005_unrelated_later_page: summarizeCoveragePlan(laterPlan)
      }));
    }
    const grantIndex = selectedIds.indexOf(grant.temporaryCoverageGrantId);
    expect(grantIndex).toBeGreaterThanOrEqual(0);
    const grantAfterId = grantIndex > 0 ? selectedIds[grantIndex - 1] : undefined;
    const personal = await listWorkforcePersonalCoveragePage(pool, {
      sessionId: worker.sessionId, limit: 1,
      ...(grantAfterId === undefined ? {} : { afterId: grantAfterId })
    });
    expect(personal?.items.map(projectTemporaryCoverage)).toEqual([
      expect.objectContaining({
        id: grant.temporaryCoverageGrantId,
        subject_membership_id: worker.membershipId,
        location_id: target.locationId,
        status: "active",
        scope_semantics: "separate_record_no_implicit_union"
      })
    ]);
    const coworkerPage = await listWorkforcePersonalCoveragePage(pool, {
      sessionId: coworker.sessionId, limit: 10
    });
    expect(coworkerPage?.items).toHaveLength(10);
    expect(coworkerPage?.items.every((item) => item.subjectMembershipId === coworker.membershipId)).toBe(true);
    expect(coworkerPage?.items.some((item) => item.temporaryCoverageGrantId === grant.temporaryCoverageGrantId)).toBe(false);
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: ["notes"] }
    })).resolves.toMatchObject({
      allowed: true,
      authority: "temporary_coverage",
      authorityId: grant.temporaryCoverageGrantId
    });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "create", fields: ["notes"] }
    })).resolves.toMatchObject({ allowed: false });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: ["amount"] }
    })).resolves.toMatchObject({ allowed: false });

    await revokeTemporaryCoverageGrantForSubject(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
      expectedVersion: grant.version,
      reason: "Integration revocation",
      idempotencyKey: randomUUID()
    });
    expect(await listTemporaryCoverageGrants(pool, {
      sessionId: target.owner.sessionId,
      locationId: target.locationId,
      status: "revoked",
      limit: 10
    })).toMatchObject({
      items: [expect.objectContaining({
        temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
        version: 2,
        status: "revoked",
        canRevoke: false
      })]
    });
    expect(await listWorkforcePersonalCoveragePage(pool, {
      sessionId: worker.sessionId, limit: 1,
      ...(grantAfterId === undefined ? {} : { afterId: grantAfterId })
    })).toMatchObject({
      items: [expect.objectContaining({
        temporaryCoverageGrantId: grant.temporaryCoverageGrantId,
        status: "revoked"
      })]
    });
    await expect(evaluateWorkforceLiveAccess(pool, {
      sessionId: worker.sessionId,
      locationId: target.locationId,
      policy: { action: "view", fields: ["notes"] }
    })).resolves.toMatchObject({ allowed: false });
  });
});
