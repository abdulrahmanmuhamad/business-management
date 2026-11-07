import { formatInstantForLocationInput, locationLocalDateTimeToInstant } from "./location-local-time";
import { dollarsToMinorUnits } from "../app/module-client-utils";

export type PncReviewField = "start" | "end" | "total" | "page";
export type PncReviewErrors = Partial<Record<PncReviewField, string>>;

const timeProblem = {
  malformed: "Enter a date and time.",
  nonexistent: "This time does not exist on that day (clocks moved forward). Pick another time.",
  ambiguous: "This time happens twice that day (clocks moved back). Pick a time just before or after.",
  timezone: "The store's time zone could not be read. Reload the page."
} as const;

/** Store-time input value for a stored UTC instant ("" when not read). */
export function storeTimeInput(instant: unknown, timezone: string): string {
  return typeof instant === "string" && instant !== "" ? formatInstantForLocationInput(instant, timezone) : "";
}

/** Readable store-time text for a stored UTC instant. */
export function storeTimeText(instant: unknown, timezone: string): string {
  if (typeof instant !== "string" || instant === "") return "Not read";
  const parsed = new Date(instant);
  if (!Number.isFinite(parsed.getTime())) return "Not read";
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone, dateStyle: "medium", timeStyle: "short" }).format(parsed);
  } catch {
    return parsed.toISOString();
  }
}

/**
 * Checks the review form's store-time and money fields and turns them into what the server stores.
 * Empty start, end and total stay empty (the report then waits for review); anything typed must be valid.
 */
export function readPncReview(input: { readonly start: string; readonly end: string; readonly total: string; readonly page: string }, timezone: string):
  { readonly ok: true; readonly startsAt: string | null; readonly endsAt: string | null; readonly totalMinorUnits: string | null; readonly page: number }
  | { readonly ok: false; readonly errors: PncReviewErrors } {
  const errors: PncReviewErrors = {};
  const instant = (value: string, field: "start" | "end"): string | null => {
    if (value.trim() === "") return null;
    const result = locationLocalDateTimeToInstant(value.trim(), timezone);
    if (result.ok) return result.instant;
    errors[field] = timeProblem[result.reason];
    return null;
  };
  const startsAt = instant(input.start, "start"), endsAt = instant(input.end, "end");
  if (startsAt !== null && endsAt !== null && Date.parse(endsAt) <= Date.parse(startsAt)) errors.end = "The report end must be after its start.";
  let totalMinorUnits: string | null = null;
  if (input.total.trim() !== "") {
    totalMinorUnits = dollarsToMinorUnits(input.total);
    if (totalMinorUnits === null) errors.total = "Enter the total in dollars, like 1,250.00.";
  }
  const page = Number(input.page);
  if (!Number.isInteger(page) || page < 1) errors.page = "Enter the page number, 1 or more.";
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, startsAt, endsAt, totalMinorUnits, page };
}

/** Posted reports from the loaded list that are still in force (no posted replacement for them in the list). */
export function replaceableReports(items: readonly Record<string, unknown>[]): readonly Record<string, unknown>[] {
  const replaced = new Set(items.filter((item) => item.status === "posted" && typeof item.replaces_report_id === "string").map((item) => String(item.replaces_report_id)));
  return items.filter((item) => item.status === "posted" && typeof item.matched_report_id === "string" && !replaced.has(String(item.matched_report_id)));
}
