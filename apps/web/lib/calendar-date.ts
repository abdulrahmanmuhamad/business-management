/**
 * A calendar date from a query string: YYYY-MM-DD that is a real day (no month 13, day 99, 30 February or 29 February
 * in a non-leap year), or "" for anything else, so a page falls back to its default instead of failing.
 * Post-#252 audit CP29: shared by the Schedule and My workspace pages.
 */
export function calendarDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return "";
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value ? value : "";
}
