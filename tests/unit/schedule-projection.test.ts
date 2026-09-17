import { describe, expect, it, vi } from "vitest";
import {
  getCurrentPublishedScheduleProjection,
  type CurrentPublishedScheduleProjection,
  type CurrentPublishedScheduleProjectionAssignment,
  type DatabasePool
} from "@bm/database";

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
