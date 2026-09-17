import { describe, expect, it } from "vitest";
import {
  canonicalizeRfc3339Utc,
  isoWeekday,
  materializeOverrideInterval,
  materializeScheduleDraft
} from "../../packages/domain/src/index.js";

const subjectMembershipId = "10000000-0000-4000-8000-000000000001";
const locationShiftTemplateId = "10000000-0000-4000-8000-000000000002";

function draft(overrides: Record<string, unknown> = {}) {
  return {
    fromDate: "2026-09-14",
    throughDate: "2026-09-20",
    timezone: "America/New_York",
    assignmentIntents: [{
      subjectMembershipId,
      locationShiftTemplateId,
      weekdays: [1, 3, 7],
      template: { localStartTime: "06:00:00", localEndTime: "14:00:00", endDayOffset: 0 as const }
    }],
    ...overrides
  };
}

describe("BM-009 finite schedule materialization", () => {
  it("uses ISO Monday-through-Sunday weekdays and inclusive finite bounds", () => {
    expect(isoWeekday("2026-09-14")).toBe(1);
    expect(isoWeekday("2026-09-20")).toBe(7);
    const assignments = materializeScheduleDraft(draft());
    expect(assignments.map((assignment) => assignment.localDate)).toEqual([
      "2026-09-14", "2026-09-16", "2026-09-20"
    ]);
    expect(assignments[0]).toMatchObject({
      resolvedStartAt: "2026-09-14T10:00:00Z",
      resolvedEndAt: "2026-09-14T18:00:00Z",
      startUtcOffsetSeconds: -14_400,
      endUtcOffsetSeconds: -14_400,
      overlapApproved: false
    });
  });

  it("resolves overnight intervals independently across the spring and autumn DST changes", () => {
    const spring = materializeScheduleDraft(draft({
      fromDate: "2026-03-07", throughDate: "2026-03-07",
      assignmentIntents: [{
        subjectMembershipId, locationShiftTemplateId, weekdays: [6],
        template: { localStartTime: "22:00", localEndTime: "22:00", endDayOffset: 1 as const }
      }]
    }))[0];
    expect(spring).toMatchObject({
      resolvedStartAt: "2026-03-08T03:00:00Z",
      resolvedEndAt: "2026-03-09T02:00:00Z",
      startUtcOffsetSeconds: -18_000,
      endUtcOffsetSeconds: -14_400
    });
    const autumn = materializeScheduleDraft(draft({
      fromDate: "2026-10-31", throughDate: "2026-10-31",
      assignmentIntents: [{
        subjectMembershipId, locationShiftTemplateId, weekdays: [6],
        template: { localStartTime: "22:00", localEndTime: "22:00", endDayOffset: 1 as const }
      }]
    }))[0];
    expect(autumn).toMatchObject({
      resolvedStartAt: "2026-11-01T02:00:00Z",
      resolvedEndAt: "2026-11-02T03:00:00Z",
      startUtcOffsetSeconds: -14_400,
      endUtcOffsetSeconds: -18_000
    });
  });

  it("rejects nonexistent and ambiguous wall times instead of silently shifting them", () => {
    expect(() => materializeScheduleDraft(draft({
      fromDate: "2026-03-08", throughDate: "2026-03-08",
      assignmentIntents: [{
        subjectMembershipId, locationShiftTemplateId, weekdays: [7],
        template: { localStartTime: "02:30", localEndTime: "04:00", endDayOffset: 0 as const }
      }]
    }))).toThrow(/does not exist/iu);
    expect(() => materializeScheduleDraft(draft({
      fromDate: "2026-11-01", throughDate: "2026-11-01",
      assignmentIntents: [{
        subjectMembershipId, locationShiftTemplateId, weekdays: [7],
        template: { localStartTime: "01:30", localEndTime: "03:00", endDayOffset: 0 as const }
      }]
    }))).toThrow(/ambiguous/iu);
  });

  it("rejects invalid recurrence and schedules that exceed the Foundation publish bound", () => {
    expect(() => materializeScheduleDraft(draft({
      assignmentIntents: [{
        subjectMembershipId, locationShiftTemplateId, weekdays: [1, 1],
        template: { localStartTime: "06:00", localEndTime: "14:00", endDayOffset: 0 as const }
      }]
    }))).toThrow(/ISO weekdays/iu);
    expect(() => materializeScheduleDraft(draft({
      fromDate: "2026-01-01", throughDate: "2046-01-01",
      assignmentIntents: [{
        subjectMembershipId, locationShiftTemplateId, weekdays: [1],
        template: { localStartTime: "06:00", localEndTime: "14:00", endDayOffset: 0 as const }
      }]
    }))).toThrow(/more than 1000/iu);
  });
});

describe("BM-009 single-date override materialization", () => {
  it("derives local facts and offsets from explicit instants in the target timezone", () => {
    expect(materializeOverrideInterval({
      localDate: "2026-09-14",
      timezone: "America/New_York",
      startsAt: "2026-09-14T07:00:00-04:00",
      endsAt: "2026-09-14T15:00:00-04:00"
    })).toEqual({
      localStartAt: "2026-09-14T07:00:00",
      localEndAt: "2026-09-14T15:00:00",
      resolvedStartAt: "2026-09-14T11:00:00+00:00",
      resolvedEndAt: "2026-09-14T19:00:00+00:00",
      startUtcOffsetSeconds: -14_400,
      endUtcOffsetSeconds: -14_400
    });
  });

  it("canonicalizes equivalent offsets without losing Foundation microseconds", () => {
    expect([
      "2026-09-14T07:00:00.123456-04:00",
      "2026-09-14T11:00:00.123456Z",
      "2026-09-14T11:00:00.1234560+00:00"
    ].map(canonicalizeRfc3339Utc)).toEqual([
      "2026-09-14T11:00:00.123456+00:00",
      "2026-09-14T11:00:00.123456+00:00",
      "2026-09-14T11:00:00.123456+00:00"
    ]);
    expect(canonicalizeRfc3339Utc("2026-01-01T00:15:00+05:45"))
      .toBe("2025-12-31T18:30:00+00:00");
    expect(() => canonicalizeRfc3339Utc("2026-09-14T11:00:00.1234567Z"))
      .toThrow(/microsecond precision/iu);
  });

  it("preserves fractional precision in local and resolved override facts", () => {
    expect(materializeOverrideInterval({
      localDate: "2026-09-14",
      timezone: "America/New_York",
      startsAt: "2026-09-14T07:00:00.123456-04:00",
      endsAt: "2026-09-14T15:00:00.654321-04:00"
    })).toEqual({
      localStartAt: "2026-09-14T07:00:00.123456",
      localEndAt: "2026-09-14T15:00:00.654321",
      resolvedStartAt: "2026-09-14T11:00:00.123456+00:00",
      resolvedEndAt: "2026-09-14T19:00:00.654321+00:00",
      startUtcOffsetSeconds: -14_400,
      endUtcOffsetSeconds: -14_400
    });
  });

  it("rejects offset-free, reversed, and off-date override intervals", () => {
    expect(() => materializeOverrideInterval({
      localDate: "2026-09-14", timezone: "America/New_York",
      startsAt: "2026-09-14T07:00:00", endsAt: "2026-09-14T15:00:00Z"
    })).toThrow(/explicit UTC offset/iu);
    expect(() => materializeOverrideInterval({
      localDate: "2026-09-14", timezone: "America/New_York",
      startsAt: "2026-09-14T19:00:00Z", endsAt: "2026-09-14T11:00:00Z"
    })).toThrow(/follow/iu);
    expect(() => materializeOverrideInterval({
      localDate: "2026-09-14", timezone: "America/New_York",
      startsAt: "2026-09-15T11:00:00Z", endsAt: "2026-09-15T19:00:00Z"
    })).toThrow(/target local date/iu);
  });
});
