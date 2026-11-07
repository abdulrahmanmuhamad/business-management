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
