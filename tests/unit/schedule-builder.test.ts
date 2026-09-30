import { describe, expect, it } from "vitest";
import {
  normalizedScheduleWeekdays,
  scheduleDraftAssignments,
  validateSchedulePatterns,
  type ScheduleBuilderTemplate,
  type SchedulePatternRow
} from "../../apps/web/lib/schedule-builder";

const day: ScheduleBuilderTemplate = {
  id: "day", localStart: "08:00", localEnd: "16:00", endDayOffset: 0
};
const overnight: ScheduleBuilderTemplate = {
  id: "overnight", localStart: "18:00", localEnd: "06:00", endDayOffset: 1
};
const early: ScheduleBuilderTemplate = {
  id: "early", localStart: "05:00", localEnd: "10:00", endDayOffset: 0
};

function row(id: number, employee: string, templateId: string, weekdays: readonly number[]): SchedulePatternRow {
  return {
    id,
    employeeLocationId: `assignment-${employee}`,
    subjectMembershipId: `membership-${employee}`,
    employeeLabel: employee,
    templateId,
    weekdays
  };
}

describe("schedule multi-pattern builder", () => {
  it("maps Every day to all seven normalized ISO weekdays", () => {
    expect(normalizedScheduleWeekdays([7, 1, 4, 2, 6, 3, 5])).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(scheduleDraftAssignments([row(1, "A", "day", [7, 1, 2, 3, 4, 5, 6])])).toEqual([{
      subject_membership_id: "membership-A",
      shift_template_id: "day",
      weekdays: [1, 2, 3, 4, 5, 6, 7]
    }]);
  });

  it("rejects exact duplicates and overlapping patterns for one employee", () => {
    expect(validateSchedulePatterns([
      row(1, "A", "day", [1, 3]), row(2, "A", "day", [3, 1])
    ], [day, overnight])).toMatch(/exact duplicates/u);
    expect(validateSchedulePatterns([
      row(1, "A", "overnight", [1]), row(2, "A", "early", [2])
    ], [day, overnight, early])).toMatch(/overlap/u);
  });

  it("allows different employees and nonconflicting weekday patterns", () => {
    expect(validateSchedulePatterns([
      row(1, "A", "day", [1, 3, 5]), row(2, "A", "overnight", [2, 4]),
      row(3, "B", "day", [1, 2, 3, 4, 5, 6, 7])
    ], [day, overnight])).toBeNull();
  });

  it("requires every row to be complete", () => {
    expect(validateSchedulePatterns([{
      ...row(1, "A", "day", [1]), subjectMembershipId: ""
    }], [day])).toMatch(/needs an employee/u);
  });
});
