export const scheduleWeekdays = [1, 2, 3, 4, 5, 6, 7] as const;

export interface ScheduleBuilderTemplate {
  readonly id: string;
  readonly localStart: string;
  readonly localEnd: string;
  readonly endDayOffset: number;
}

export interface SchedulePatternRow {
  readonly id: number;
  readonly employeeLocationId: string;
  readonly subjectMembershipId: string;
  readonly employeeLabel: string;
  readonly templateId: string;
  readonly weekdays: readonly number[];
}

export interface ScheduleDraftAssignmentPayload {
  readonly subject_membership_id: string;
  readonly shift_template_id: string;
  readonly weekdays: readonly number[];
}

const minutesPerDay = 24 * 60;
const minutesPerWeek = 7 * minutesPerDay;

function timeMinutes(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/u.exec(value);
  if (match === null) return null;
  const hours = Number(match[1]), minutes = Number(match[2]);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59
    ? hours * 60 + minutes : null;
}

function intervals(row: SchedulePatternRow, template: ScheduleBuilderTemplate) {
  const startMinutes = timeMinutes(template.localStart), endMinutes = timeMinutes(template.localEnd);
  if (startMinutes === null || endMinutes === null || ![0, 1].includes(template.endDayOffset)) return [];
  return row.weekdays.map((weekday) => ({
    start: (weekday - 1) * minutesPerDay + startMinutes,
    end: (weekday - 1 + template.endDayOffset) * minutesPerDay + endMinutes
  }));
}

function patternsOverlap(
  left: SchedulePatternRow,
  leftTemplate: ScheduleBuilderTemplate,
  right: SchedulePatternRow,
  rightTemplate: ScheduleBuilderTemplate
): boolean {
  for (const leftInterval of intervals(left, leftTemplate)) {
    for (const rightInterval of intervals(right, rightTemplate)) {
      for (const weekOffset of [-minutesPerWeek, 0, minutesPerWeek]) {
        const rightStart = rightInterval.start + weekOffset;
        const rightEnd = rightInterval.end + weekOffset;
        if (leftInterval.start < rightEnd && rightStart < leftInterval.end) return true;
      }
    }
  }
  return false;
}

export function normalizedScheduleWeekdays(values: readonly number[]): readonly number[] {
  return [...new Set(values)].filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
    .sort((left, right) => left - right);
}

export function validateSchedulePatterns(
  rows: readonly SchedulePatternRow[],
  templates: readonly ScheduleBuilderTemplate[]
): string | null {
  if (rows.length === 0) return "Add at least one employee pattern.";
  const templatesById = new Map(templates.map((template) => [template.id, template]));
  for (const [index, row] of rows.entries()) {
    if (row.employeeLocationId === "" || row.subjectMembershipId === "" || row.templateId === "" ||
        row.weekdays.length === 0 || normalizedScheduleWeekdays(row.weekdays).length !== row.weekdays.length ||
        !templatesById.has(row.templateId)) {
      return `Employee Pattern ${index + 1} needs an employee, shift template, and one or more weekdays.`;
    }
  }
  for (let leftIndex = 0; leftIndex < rows.length; leftIndex += 1) {
    const left = rows[leftIndex];
    if (left === undefined) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < rows.length; rightIndex += 1) {
      const right = rows[rightIndex];
      if (right === undefined || left.subjectMembershipId !== right.subjectMembershipId) continue;
      const sameTemplate = left.templateId === right.templateId;
      const sameWeekdays = normalizedScheduleWeekdays(left.weekdays).join(",") ===
        normalizedScheduleWeekdays(right.weekdays).join(",");
      if (sameTemplate && sameWeekdays) {
        return `Employee Patterns ${leftIndex + 1} and ${rightIndex + 1} are exact duplicates.`;
      }
      const leftTemplate = templatesById.get(left.templateId);
      const rightTemplate = templatesById.get(right.templateId);
      if (leftTemplate !== undefined && rightTemplate !== undefined &&
          patternsOverlap(left, leftTemplate, right, rightTemplate)) {
        return `Employee Patterns ${leftIndex + 1} and ${rightIndex + 1} overlap for the same employee.`;
      }
    }
  }
  return null;
}

export function scheduleDraftAssignments(
  rows: readonly SchedulePatternRow[]
): readonly ScheduleDraftAssignmentPayload[] {
  return rows.map((row) => ({
    subject_membership_id: row.subjectMembershipId,
    shift_template_id: row.templateId,
    weekdays: normalizedScheduleWeekdays(row.weekdays)
  }));
}
