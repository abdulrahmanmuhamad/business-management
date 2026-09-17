import { describe, expect, it, vi } from "vitest";
import {
  getCurrentPublishedScheduleProjection,
  type CurrentPublishedScheduleProjection,
  type CurrentPublishedScheduleProjectionAssignment,
  type DatabasePool
} from "@bm/database";
import {
  paginateAssignmentProjection,
  parseAssignmentCursor,
  type AssignmentCursorScope
} from "../../apps/web/lib/assignment-cursor.js";
import {
  listLocationScheduleAssignments,
  type PublicCurrentScheduleProjection
} from "../../apps/web/lib/scheduling.js";

const secret = "synthetic-current-projection-cursor-secret-32-bytes";
const scope: AssignmentCursorScope = {
  actorUserId: "40000000-0000-0000-0000-000000000001",
  tenantId: "40000000-0000-0000-0000-000000000002",
  locationId: "30000000-0000-0000-0000-000000000000",
  supportGrantId: null
};

function assignment(index: number): CurrentPublishedScheduleProjectionAssignment {
  const id = index.toString(16).padStart(32, "0");
  const uuid = `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
  return {
    assignmentId: uuid,
    version: 1,
    scheduleVersionId: "10000000-0000-0000-0000-000000000000",
    subjectMembershipId: "20000000-0000-0000-0000-000000000000",
    locationId: "30000000-0000-0000-0000-000000000000",
    locationLabel: "Synthetic location",
    timezone: "America/New_York",
    localDate: "2026-09-14",
    localStartAt: "2026-09-14T06:00:00",
    localEndAt: "2026-09-14T14:00:00",
    resolvedStartAt: "2026-09-14T10:00:00+00:00",
    resolvedEndAt: "2026-09-14T18:00:00+00:00",
    graceBeforeSeconds: 1800,
    graceAfterSeconds: 3600,
    responsibilities: [],
    state: "published"
  };
}

function projection(assignmentCount: number): CurrentPublishedScheduleProjection {
  const assignments = Array.from({ length: assignmentCount }, (_, index) => assignment(index + 1));
  return {
    locationId: "30000000-0000-0000-0000-000000000000",
    locationLabel: "Synthetic location",
    timezone: "America/New_York",
    currentScheduleVersionId: assignmentCount === 0
      ? null
      : "10000000-0000-0000-0000-000000000000",
    currentScheduleVersion: assignmentCount === 0 ? null : 1,
    scheduleStatus: assignmentCount === 0 ? null : "published",
    fromDate: assignmentCount === 0 ? null : "2026-09-14",
    throughDate: assignmentCount === 0 ? null : "2026-09-20",
    assignments
  };
}

function instrumentedPool(result: CurrentPublishedScheduleProjection) {
  const query = vi.fn(async (statement: string) => ({
    rows: statement.startsWith("SELECT bm.get_current_published_schedule_projection")
      ? [{ result }]
      : []
  }));
  const client = {
    query,
    on: vi.fn(),
    off: vi.fn(),
    release: vi.fn()
  };
  return {
    pool: { connect: vi.fn(async () => client) } as unknown as DatabasePool,
    query
  };
}

function snapshotIdentity(value: PublicCurrentScheduleProjection) {
  return {
    locationId: value.locationId,
    locationLabel: value.locationLabel,
    timezone: value.timezone,
    currentScheduleVersionId: value.currentScheduleVersionId,
    currentScheduleVersion: value.currentScheduleVersion,
    scheduleStatus: value.scheduleStatus,
    fromDate: value.fromDate,
    throughDate: value.throughDate
  };
}

function capabilityStatements(query: ReturnType<typeof vi.fn>): string[] {
  return query.mock.calls.map(([statement]) => String(statement)).filter((statement) =>
    statement.startsWith("SELECT bm.get_current_published_schedule_projection")
  );
}

function expectNoRejectedReads(query: ReturnType<typeof vi.fn>): void {
  const statements = query.mock.calls.map(([statement]) => String(statement));
  expect(statements.some((statement) => statement.includes("list_dated_shift_assignments"))).toBe(false);
  expect(statements.some((statement) => statement.includes("get_schedule_assignment_context"))).toBe(false);
}

describe("current published schedule projection wrapper", () => {
  it.each([0, 1000])(
    "uses one Foundation capability call for a %i-assignment projection",
    async (assignmentCount) => {
      const result = projection(assignmentCount);
      const query = vi.fn(async (statement: string) => ({
        rows: statement.startsWith("SELECT bm.get_current_published_schedule_projection")
          ? [{ result }]
          : []
      }));
      const client = {
        query,
        on: vi.fn(),
        off: vi.fn(),
        release: vi.fn()
      };
      const connect = vi.fn(async () => client);
      const pool = { connect } as unknown as DatabasePool;

      await expect(getCurrentPublishedScheduleProjection(pool, {
        sessionId: "40000000-0000-0000-0000-000000000000",
        locationId: result.locationId
      })).resolves.toEqual(result);

      expect(connect).toHaveBeenCalledTimes(1);
      const statements = query.mock.calls.map(([statement]) => statement);
      expect(statements.filter((statement) =>
        statement.startsWith("SELECT bm.get_current_published_schedule_projection")
      )).toHaveLength(1);
      expect(statements.some((statement) => statement.includes("list_dated_shift_assignments"))).toBe(false);
      expect(statements.some((statement) => statement.includes("get_schedule_assignment_context"))).toBe(false);
    }
  );
});

describe("Workforce current assignment-list projection", () => {
  it("returns authorized empty with exactly one Foundation projection and no probing", async () => {
    const database = instrumentedPool(projection(0));
    const result = await listLocationScheduleAssignments(database.pool, {
      sessionId: "40000000-0000-0000-0000-000000000000",
      locationId: scope.locationId
    });

    expect(result).toMatchObject({
      currentScheduleVersionId: null,
      currentScheduleVersion: null,
      scheduleStatus: null,
      assignments: []
    });
    expect(capabilityStatements(database.query)).toHaveLength(1);
    expectNoRejectedReads(database.query);
  });

  it("uses one projection for each 1,000-row first/cursor page without N+1 reads", async () => {
    const database = instrumentedPool(projection(1000));
    const firstProjection = await listLocationScheduleAssignments(database.pool, {
      sessionId: "40000000-0000-0000-0000-000000000000",
      locationId: scope.locationId
    });
    const first = paginateAssignmentProjection({
      items: firstProjection.assignments,
      snapshotIdentity: snapshotIdentity(firstProjection),
      limit: 50,
      cursor: null,
      secret,
      scope
    });
    expect(first.items).toHaveLength(50);
    expect(capabilityStatements(database.query)).toHaveLength(1);

    const cursor = parseAssignmentCursor(first.nextCursor ?? "", secret, scope);
    expect(cursor).not.toBeNull();
    const secondProjection = await listLocationScheduleAssignments(database.pool, {
      sessionId: "40000000-0000-0000-0000-000000000000",
      locationId: scope.locationId
    });
    const second = paginateAssignmentProjection({
      items: secondProjection.assignments,
      snapshotIdentity: snapshotIdentity(secondProjection),
      limit: 100,
      cursor,
      secret,
      scope
    });
    expect(second.items).toHaveLength(100);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(150);
    expect(capabilityStatements(database.query)).toHaveLength(2);
    expectNoRejectedReads(database.query);
  });
});
