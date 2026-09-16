import { describe, expect, it } from "vitest";
import {
  encodeAssignmentCursor,
  parseAssignmentCursor,
  parseAssignmentLimit,
  parsePublishScheduleBody,
  parseScheduleDraftBody,
  parseScheduleOverrideBody,
  parseShiftTemplateBody,
  scheduleIdempotencyKey
} from "../../apps/web/lib/scheduling-api.js";

const membershipId = "10000000-0000-4000-8000-000000000001";
const templateId = "10000000-0000-4000-8000-000000000002";
const assignmentId = "10000000-0000-4000-8000-000000000003";

describe("BM-009 frozen request validation", () => {
  it("accepts exact template, draft, publish, and override shapes", () => {
    expect(parseShiftTemplateBody({
      name: "Opening", local_start: "06:00", local_end: "14:00", end_day_offset: 0,
      grace_before_minutes: 17, grace_after_minutes: 43
    })).not.toBeNull();
    expect(parseScheduleDraftBody({
      from_date: "2026-09-14", through_date: "2026-09-20", timezone: "America/New_York",
      assignments: [{ subject_membership_id: membershipId, shift_template_id: templateId, weekdays: [1, 7] }]
    })).not.toBeNull();
    expect(parsePublishScheduleBody({ expected_version: 1 })).toEqual({ expected_version: 1 });
    expect(parseScheduleOverrideBody({
      expected_version: 2, assignment_id: assignmentId,
      starts_at: "2026-09-14T11:00:00Z", ends_at: "2026-09-14T19:00:00Z",
      subject_membership_id: membershipId, notes: "Single date"
    })).not.toBeNull();
  });

  it("makes template, employee-location, and responsibility injection impossible", () => {
    const override = {
      expected_version: 2, assignment_id: assignmentId,
      starts_at: "2026-09-14T11:00:00Z", ends_at: "2026-09-14T19:00:00Z",
      subject_membership_id: membershipId
    };
    expect(parseScheduleOverrideBody({ ...override, shift_template_id: templateId })).toBeNull();
    expect(parseScheduleOverrideBody({ ...override, employee_location_id: assignmentId })).toBeNull();
    expect(parseScheduleOverrideBody({ ...override, responsibilities: ["operations"] })).toBeNull();
    expect(parseScheduleDraftBody({
      from_date: "2026-09-14", through_date: "2026-09-20", timezone: "America/New_York",
      assignments: [{
        subject_membership_id: membershipId, shift_template_id: templateId,
        weekdays: [1], responsibilities: ["operations"]
      }]
    })).toBeNull();
    expect(parsePublishScheduleBody({ expected_version: 1, assignments: [] })).toBeNull();
  });

  it("enforces contract bounds and canonical ISO weekday input", () => {
    expect(parseShiftTemplateBody({
      name: " ", local_start: "6:00", local_end: "14:00", end_day_offset: 2,
      grace_before_minutes: -1, grace_after_minutes: 241
    })).toBeNull();
    expect(parseScheduleDraftBody({
      from_date: "2026-09-14", through_date: "2026-09-20", timezone: "America/New_York",
      assignments: [{ subject_membership_id: membershipId, shift_template_id: templateId, weekdays: [1, 1] }]
    })).toBeNull();
    expect(parseAssignmentLimit("0")).toBeNull();
    expect(parseAssignmentLimit("101")).toBeNull();
    expect(parseAssignmentLimit(null)).toBe(50);
  });

  it("round-trips bounded assignment cursors and rejects malformed cursors", () => {
    const cursor = { fromDate: "2026-09-15", throughDate: "2027-09-16", offset: 50 };
    expect(parseAssignmentCursor(encodeAssignmentCursor(cursor))).toEqual(cursor);
    expect(parseAssignmentCursor("not-json")).toBeNull();
    const tooWide = Buffer.from(JSON.stringify({
      v: 1, f: "2026-01-01", t: "2028-01-01", o: 0
    })).toString("base64url");
    expect(parseAssignmentCursor(tooWide)).toBeNull();
  });

  it("uses the frozen one-to-128 character idempotency envelope", () => {
    expect(scheduleIdempotencyKey(new Request("http://localhost", { headers: { "idempotency-key": "x" } }))).toBe("x");
    expect(scheduleIdempotencyKey(new Request("http://localhost", {
      headers: { "idempotency-key": "x".repeat(128) }
    }))).not.toBeNull();
    expect(scheduleIdempotencyKey(new Request("http://localhost", {
      headers: { "idempotency-key": "x".repeat(129) }
    }))).toBeNull();
  });
});
