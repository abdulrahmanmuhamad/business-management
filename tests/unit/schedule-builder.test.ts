import { describe, expect, it } from "vitest";
import {
  loadAllCursorPages,
  normalizedScheduleWeekdays,
  scheduleBaselineKey,
  scheduleDraftAssignments,
  scheduleReplacementCounts,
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

  it("loads more than 125 assignments with bounded pages, deterministic dedupe, and progress", async () => {
    const all = Array.from({ length: 130 }, (_, id) => ({ id: `assignment-${id.toString().padStart(3, "0")}` }));
    const progress: number[] = [];
    const result = await loadAllCursorPages({
      fetchPage: async (cursor) => cursor === null
        ? { items: all.slice(0, 100), next_cursor: "page-2" }
        : { items: [all[99] as { id: string }, ...all.slice(100)], next_cursor: null },
      onProgress: (loaded) => progress.push(loaded)
    });
    expect(result.pages).toBe(2);
    expect(result.items).toHaveLength(130);
    expect(new Set(result.items.map((item) => item.id)).size).toBe(130);
    expect(progress).toEqual([100, 130]);
  });

  it("rejects a repeated cursor instead of looping", async () => {
    await expect(loadAllCursorPages({
      fetchPage: async () => ({ items: [{ id: "a" }], next_cursor: "repeat" })
    })).rejects.toThrow(/repeated cursor/u);
  });

  it("distinguishes retained, added, changed, and deliberately removed employees", () => {
    const baseline = [row(1, "A", "day", [1]), row(2, "B", "day", [2]), row(3, "C", "day", [3])];
    const current = [baseline[0] as SchedulePatternRow, { ...baseline[1] as SchedulePatternRow, weekdays: [4] }, row(4, "D", "day", [5])];
    expect(scheduleReplacementCounts({
      baselineRows: baseline, currentRows: current,
      baselineFromDate: "2026-10-01", baselineThroughDate: "2026-10-07",
      fromDate: "2026-10-01", throughDate: "2026-10-07"
    })).toEqual({ retained: 1, added: 1, changed: 1, removed: 1, removedLabels: ["C"] });
    expect(scheduleBaselineKey({
      scheduleId: "schedule", version: 2, fromDate: "2026-10-01", throughDate: "2026-10-07"
    })).not.toBe(scheduleBaselineKey({
      scheduleId: "replacement", version: 1, fromDate: "2026-10-01", throughDate: "2026-10-07"
    }));
  });

  it("detects a stale published baseline before replacement submission or publication", () => {
    const reviewed = scheduleBaselineKey({
      scheduleId: "published-a", version: 2, fromDate: "2026-10-01", throughDate: "2026-10-07"
    });
    const refreshed = scheduleBaselineKey({
      scheduleId: "published-b", version: 1, fromDate: "2026-10-01", throughDate: "2026-10-07"
    });
    expect(refreshed).not.toBe(reviewed);
  });
});
