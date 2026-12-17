import { locationLocalDateTimeToInstant } from "./location-local-time";

export type WorkTimeField = "starts_at" | "ends_at" | "break_starts_at" | "break_ends_at";
export type WorkTimeErrors = Partial<Record<WorkTimeField, string>>;

const timeProblem = {
  malformed: "Enter a date and time.",
  nonexistent: "This time does not exist on that day (clocks moved forward). Pick another time.",
  ambiguous: "This time happens twice that day (clocks moved back). Pick a time just before or after.",
  timezone: "The location's time zone could not be read. Reload the page."
} as const;

/** Checks start, end and the optional break of a work-time form and says what is wrong beside each field. */
export function readWorkTimes(input: Readonly<Record<WorkTimeField, string>>, zone: string):
  { readonly ok: true; readonly startsAt: string; readonly endsAt: string; readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[] }
  | { readonly ok: false; readonly errors: WorkTimeErrors } {
  const errors: WorkTimeErrors = {};
  const read = (field: WorkTimeField, required: boolean): string | null => {
    const value = input[field].trim();
    if (value === "") { if (required) errors[field] = "Enter a date and time."; return null; }
    const result = locationLocalDateTimeToInstant(value, zone);
    if (result.ok) return result.instant;
    errors[field] = timeProblem[result.reason];
    return null;
  };
  const startsAt = read("starts_at", true), endsAt = read("ends_at", true);
  const breakStart = read("break_starts_at", false), breakEnd = read("break_ends_at", false);
  if (startsAt !== null && endsAt !== null && Date.parse(endsAt) <= Date.parse(startsAt)) errors.ends_at = "The end must be after the start.";
  if ((breakStart === null) !== (breakEnd === null) && !errors.break_starts_at && !errors.break_ends_at) {
    if (breakStart === null) errors.break_starts_at = "Enter the break start, or clear the break end."; else errors.break_ends_at = "Enter the break end, or clear the break start.";
  }
  if (breakStart !== null && breakEnd !== null) {
    if (Date.parse(breakEnd) <= Date.parse(breakStart)) errors.break_ends_at = "The break end must be after its start.";
    else if (startsAt !== null && endsAt !== null && (Date.parse(breakStart) < Date.parse(startsAt) || Date.parse(breakEnd) > Date.parse(endsAt))) errors.break_starts_at = "The break must be inside the time worked.";
  }
  if (Object.keys(errors).length > 0 || startsAt === null || endsAt === null) return { ok: false, errors };
  return { ok: true, startsAt, endsAt, breaks: breakStart !== null && breakEnd !== null ? [{ starts_at: breakStart, ends_at: breakEnd }] : [] };
}

export type DayWorkTimeField = "work_date" | "start_time" | "end_time" | "break_start_time" | "break_end_time";
export type DayWorkTimeErrors = Partial<Record<DayWorkTimeField, string>>;

function nextDay(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const value = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + 1));
  return value.toISOString().slice(0, 10);
}

/**
 * Extra-time form: one day plus clock times. The day is the day the work started; an end (or break)
 * time that is not after the start rolls to the next day, so 7:00 PM to 7:00 AM is an overnight shift.
 */
export function readDayWorkTimes(input: Readonly<Record<DayWorkTimeField, string>>, zone: string):
  { readonly ok: true; readonly startsAt: string; readonly endsAt: string; readonly endsNextDay: boolean; readonly breaks: readonly { readonly starts_at: string; readonly ends_at: string }[] }
  | { readonly ok: false; readonly errors: DayWorkTimeErrors } {
  const date = input.work_date.trim(), start = input.start_time.trim(), end = input.end_time.trim();
  const breakStart = input.break_start_time.trim(), breakEnd = input.break_end_time.trim();
  const errors: DayWorkTimeErrors = {};
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) errors.work_date = "Pick the day you started working.";
  if (!/^\d{2}:\d{2}$/u.test(start)) errors.start_time = "Enter the time you started.";
  if (!/^\d{2}:\d{2}$/u.test(end)) errors.end_time = "Enter the time you finished.";
  else if (end === start) errors.end_time = "The finish time must be different from the start time.";
  if ((breakStart === "") !== (breakEnd === "")) {
    if (breakStart === "") errors.break_start_time = "Enter the break start, or clear the break end."; else errors.break_end_time = "Enter the break end, or clear the break start.";
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  const endsNextDay = end < start;
  const breakStartDate = breakStart !== "" && breakStart < start ? nextDay(date) : date;
  const breakEndDate = breakEnd !== "" && breakEnd <= breakStart ? nextDay(breakStartDate) : breakStartDate;
  const result = readWorkTimes({
    starts_at: `${date}T${start}`, ends_at: `${endsNextDay ? nextDay(date) : date}T${end}`,
    break_starts_at: breakStart === "" ? "" : `${breakStartDate}T${breakStart}`,
    break_ends_at: breakEnd === "" ? "" : `${breakEndDate}T${breakEnd}`
  }, zone);
  if (result.ok) return { ...result, endsNextDay };
  const map: Record<WorkTimeField, DayWorkTimeField> = { starts_at: "start_time", ends_at: "end_time", break_starts_at: "break_start_time", break_ends_at: "break_end_time" };
  const mapped: DayWorkTimeErrors = {};
  for (const [field, message] of Object.entries(result.errors) as [WorkTimeField, string][]) mapped[map[field]] = message;
  return { ok: false, errors: mapped };
}
