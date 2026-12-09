import { describe, expect, it } from "vitest";
import {
  encodeWorkforceCursor, parseEmployeeLocationChange, parsePayday, parseRate,
  parseTimeLogCreate, parseUnscheduledCreate, parseWorkforceCursor, projectUnscheduled,
  type WorkforceCursorScope
} from "../../apps/web/lib/workforce-api.js";
import type { WorkforceContinuation } from "../../packages/database/src/timekeeping-bridge.js";

const id = (suffix: string) => `10000000-0000-4000-8000-${suffix.padStart(12, "0")}`;
const secret = "synthetic-bm015-workforce-cursor-secret-longer-than-thirty-two-bytes";
const scope: WorkforceCursorScope = {
  family: "time_logs", mode: "self", actorUserId: id("1"), sessionId: id("2"),
  tenantId: id("3"), supportGrantId: null, locationId: null, limit: 2
};
const continuation: WorkforceContinuation = {
  v: 1, family: "time_logs", mode: "self", tenant: id("3"), principal: id("1"),
  location: null, scope: "opaque-authority", fence: "opaque-fence", limit: 2,
  after: id("4"), seal: "a".repeat(64)
};

describe("BM-015 workforce HTTP boundary", () => {
  it("projects the cancellation note separately from the original work reason", () => {
    const projected = projectUnscheduled({id:id("4"),version:2,subject_membership_id:id("5"),location_id:id("6"),
      original_author_id:id("5"),created_at:"2026-12-08T10:00:00Z",editable_until:"2026-12-09T10:00:00Z",
      employee_location_id:id("7"),starts_at:"2026-12-08T08:00:00Z",ends_at:"2026-12-08T09:00:00Z",breaks:[],
      reason:"Original work reason",cancellation_notes:"  Distinct cancellation\nملاحظة  ",state:"cancelled",
      reviewed_by:null,reviewed_at:null,approved_time_log_id:null,grants_live_access:false});
    expect(projected.reason).toBe("Original work reason");
    expect(projected.cancellation_notes).toBe("  Distinct cancellation\nملاحظة  ");
    expect(projectUnscheduled({...projected,cancellation_notes:null}).cancellation_notes).toBeNull();
  });
  it("encrypts and binds Foundation continuation state to every application scope dimension", () => {
    const cursor = encodeWorkforceCursor(secret, scope, continuation);
    expect(cursor).not.toContain(scope.tenantId);
    expect(cursor).not.toContain(continuation.scope);
    expect(parseWorkforceCursor(cursor, secret, scope)).toEqual(continuation);
    for (const changed of [
      { ...scope, actorUserId: id("5") }, { ...scope, sessionId: id("5") },
      { ...scope, tenantId: id("5") }, { ...scope, supportGrantId: id("5") },
      { ...scope, locationId: id("5") }, { ...scope, family: "unscheduled_work" as const },
      { ...scope, mode: "reviewable" as const }, { ...scope, limit: 3 }
    ]) expect(parseWorkforceCursor(cursor, secret, changed)).toBeNull();
    expect(parseWorkforceCursor(cursor, secret, { ...scope, limit: null })).toEqual(continuation);
  });

  it("rejects tampered, malformed, oversized, or cross-key cursors", () => {
    const cursor = encodeWorkforceCursor(secret, scope, continuation);
    const changed = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
    expect(parseWorkforceCursor(changed, secret, scope)).toBeNull();
    expect(parseWorkforceCursor(cursor, `${secret}-other`, scope)).toBeNull();
    expect(parseWorkforceCursor("x".repeat(2001), secret, scope)).toBeNull();
    expect(parseWorkforceCursor("not-a-cursor", secret, scope)).toBeNull();
  });

  it("strictly parses exact time, breaks, rates, paydays, and employee-location changes", () => {
    const work = {
      employee_location_id: id("6"), shift_assignment_id: id("7"),
      starts_at: "2026-09-24T08:00:00-04:00", ends_at: "2026-09-24T16:00:00-04:00",
      breaks: [{ starts_at: "2026-09-24T12:00:00-04:00", ends_at: "2026-09-24T12:30:00-04:00" }]
    };
    expect(parseTimeLogCreate(work)).toMatchObject({ employeeLocationId: id("6"), breaks: [{ startsAt: work.breaks[0]?.starts_at }] });
    expect(parseTimeLogCreate({ ...work, tenant_id: id("3") })).toBeNull();
    expect(parseUnscheduledCreate({ ...work, reason: "Actual unscheduled work", shift_assignment_id: undefined })).toBeNull();
    expect(parseUnscheduledCreate({ employee_location_id: id("6"), starts_at: work.starts_at,
      ends_at: work.ends_at, breaks: work.breaks, reason: "Actual unscheduled work" })).not.toBeNull();
    expect(parseRate({ hourly_rate: "18.125000", currency: "USD", effective_from: work.starts_at,
      effective_until: null, employee_location_id: id("6") })).not.toBeNull();
    expect(parseRate({ hourly_rate: "18.125000", currency: "USD", effective_from: work.starts_at,
      effective_until: null, calculation_policy_id: id("8"), employee_location_id: id("6") })).toBeNull();
    expect(parseRate({ hourly_rate: 18.125, currency: "USD", effective_from: work.starts_at,
      effective_until: null, employee_location_id: id("6") })).toBeNull();
    expect(parsePayday({ period_start: "2026-09-21", period_end: "2026-09-27", pay_date: "2026-10-02",
      workweek_policy_id: null, employee_location_id: id("6"), schedule_label: "Friday" })).not.toBeNull();
    expect(parseEmployeeLocationChange({ expected_version: 1, status: "active", payroll_state: "configured",
      employer_workweek_group_id: null })).not.toBeNull();
  });
});
