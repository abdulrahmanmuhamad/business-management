import type { ApiRecord } from "../app/module-client-utils";

/**
 * The same person on two copies of one shift (same location, same start and end) is one duty, not two.
 * Keeps one copy per (location, start, end), the one with the smallest id so the choice never changes.
 */
export function distinctShifts(items: readonly ApiRecord[]): ApiRecord[] {
  const kept = new Map<string, ApiRecord>();
  for (const item of items) {
    const key = `${String(item.location_id ?? "")}|${Date.parse(String(item.starts_at))}|${Date.parse(String(item.ends_at))}`;
    const current = kept.get(key);
    if (current === undefined || String(item.id) < String(current.id)) kept.set(key, item);
  }
  return [...kept.values()];
}

/** What to tell an employee whose schedule does not single out one shift for a report. */
export function unresolvedDutyMessage(count: number, when: "now" | "day"): string {
  if (count > 1) return `Your schedule has ${count} different shifts ${when === "now" ? "running now" : "on that day"} for this report. Ask your manager to check the schedule.`;
  return when === "now"
    ? "Your schedule doesn’t show a shift for this report right now. Ask your manager to check the schedule."
    : "Your schedule doesn’t show a shift for this report on that day. Check the date, or ask your manager to check the schedule.";
}
