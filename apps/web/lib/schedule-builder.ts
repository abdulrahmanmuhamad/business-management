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

export interface ScheduleBaseline {
  readonly scheduleId: string | null;
  readonly version: number | null;
  readonly fromDate: string | null;
  readonly throughDate: string | null;
}

export interface ScheduleReplacementCounts {
  readonly retained: number;
  readonly added: number;
  readonly changed: number;
  readonly removed: number;
  readonly removedLabels: readonly string[];
}

export interface CursorPage<T> {
  readonly items?: readonly T[];
  readonly next_cursor?: string | null;
}

export async function loadAllCursorPages<T extends { readonly id?: unknown }>(input: {
  readonly fetchPage: (cursor: string | null) => Promise<CursorPage<T>>;
  readonly onProgress?: (loaded: number, pages: number) => void;
  readonly maximumPages?: number;
}): Promise<{ readonly items: readonly T[]; readonly pages: number }> {
  const maximumPages = input.maximumPages ?? 1000;
  const cursors = new Set<string>();
  const ids = new Set<string>();
  const items: T[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    if (pages >= maximumPages) throw new Error("Assignment pagination exceeded its safe page limit.");
    if (cursor !== null) {
      if (cursors.has(cursor)) throw new Error("Assignment pagination returned a repeated cursor.");
      cursors.add(cursor);
    }
    const page = await input.fetchPage(cursor);
    pages += 1;
    for (const item of page.items ?? []) {
      const id = typeof item.id === "string" ? item.id : "";
      if (id === "" || ids.has(id)) continue;
      ids.add(id);
      items.push(item);
    }
    input.onProgress?.(items.length, pages);
    cursor = typeof page.next_cursor === "string" && page.next_cursor !== "" ? page.next_cursor : null;
  } while (cursor !== null);
  return { items, pages };
}

function rowsByEmployee(rows: readonly SchedulePatternRow[]): Map<string, readonly string[]> {
  const grouped = new Map<string, string[]>();
  for (const row of rows) {
    const signature = `${row.templateId}:${normalizedScheduleWeekdays(row.weekdays).join(",")}`;
    grouped.set(row.subjectMembershipId, [...(grouped.get(row.subjectMembershipId) ?? []), signature]);
  }
  return new Map([...grouped].map(([employee, signatures]) => [employee, signatures.sort()]));
}

export function scheduleReplacementCounts(input: {
  readonly baselineRows: readonly SchedulePatternRow[];
  readonly currentRows: readonly SchedulePatternRow[];
  readonly baselineFromDate: string | null;
  readonly baselineThroughDate: string | null;
  readonly fromDate: string;
  readonly throughDate: string;
}): ScheduleReplacementCounts {
  const baseline = rowsByEmployee(input.baselineRows);
  const current = rowsByEmployee(input.currentRows);
  const datesChanged = input.baselineFromDate !== null &&
    (input.baselineFromDate !== input.fromDate || input.baselineThroughDate !== input.throughDate);
  let retained = 0, added = 0, changed = 0, removed = 0;
  const removedLabels: string[] = [];
  for (const [employee, signatures] of current) {
    const before = baseline.get(employee);
    if (before === undefined) added += 1;
    else if (datesChanged || JSON.stringify(before) !== JSON.stringify(signatures)) changed += 1;
    else retained += 1;
  }
  for (const employee of baseline.keys()) {
    if (current.has(employee)) continue;
    removed += 1;
    removedLabels.push(input.baselineRows.find((row) => row.subjectMembershipId === employee)?.employeeLabel ?? employee);
  }
  return { retained, added, changed, removed, removedLabels: removedLabels.sort() };
}

export function scheduleBaselineKey(baseline: ScheduleBaseline): string {
  return [baseline.scheduleId ?? "none", baseline.version ?? "none", baseline.fromDate ?? "none",
    baseline.throughDate ?? "none"].join(":");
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
