/**
 * Ties extra time to the shift day it belongs to, so the day can be marked (owner, 17 Dec 2026):
 * a waiting request shows "Extra time asked · Waiting", approved extra time shows "Extra time approved"
 * and is counted on that day. Time belongs to a shift when it starts inside the shift (its end included,
 * so "I worked longer" after a 7 AM finish belongs to the night before) or on the same local day.
 */
export interface ShiftLike { readonly kind: "shift" | "extra"; readonly planned_start: string | null; readonly planned_end: string | null; readonly recorded_start: string | null; readonly recorded_end: string | null }
export interface AskLike { readonly id: string; readonly starts_at: string }

function localDate(value: string, zone: string): string {
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value)); }
  catch { return value.slice(0, 10); }
}

export function shiftFor(days: readonly ShiftLike[], at: string, zone: string): number | null {
  const time = Date.parse(at);
  if (!Number.isFinite(time)) return null;
  let sameDay: number | null = null;
  for (const [index, day] of days.entries()) {
    if (day.kind !== "shift") continue;
    const start = day.planned_start ?? day.recorded_start;
    if (start === null) continue;
    const end = day.recorded_end ?? day.planned_end ?? start;
    if (time >= Date.parse(start) && time <= Math.max(Date.parse(end), Date.parse(day.planned_end ?? end))) return index;
    if (sameDay === null && localDate(at, zone) === localDate(start, zone)) sameDay = index;
  }
  return sameDay;
}

export interface ExtraTimeMarks<A> {
  /** Waiting requests by shift-day index. */
  readonly waiting: ReadonlyMap<number, readonly A[]>;
  /** Approved extra-time rows (their indexes in days) by shift-day index. */
  readonly approved: ReadonlyMap<number, readonly number[]>;
  /** Extra-time rows shown on their shift day instead of on their own. */
  readonly folded: ReadonlySet<number>;
  /** Waiting requests that fit no shift this week; they stay in the list under the week. */
  readonly unmatched: readonly A[];
}

export function markExtraTime<A extends AskLike>(days: readonly ShiftLike[], asks: readonly A[], zone: string): ExtraTimeMarks<A> {
  const waiting = new Map<number, A[]>(), approved = new Map<number, number[]>(), folded = new Set<number>(), unmatched: A[] = [];
  for (const ask of asks) {
    const index = shiftFor(days, ask.starts_at, zone);
    if (index === null) unmatched.push(ask); else waiting.set(index, [...(waiting.get(index) ?? []), ask]);
  }
  for (const [position, day] of days.entries()) {
    if (day.kind !== "extra" || day.recorded_start === null) continue;
    const index = shiftFor(days, day.recorded_start, zone);
    if (index === null) continue;
    approved.set(index, [...(approved.get(index) ?? []), position]);
    folded.add(position);
  }
  return { waiting, approved, folded, unmatched };
}

/** A time span in epoch milliseconds, end exclusive. */
export type Span = readonly [number, number];

/** Merges spans that touch or overlap, sorted by start. */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const sorted = spans.filter(([a, b]) => b > a).map(([a, b]) => [a, b] as [number, number]).sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]); else merged.push([span[0], span[1]]);
  }
  return merged;
}

/** Milliseconds of `span` covered by `spans`. */
export function coveredMs(span: Span, spans: readonly Span[]): number {
  return mergeSpans(spans).reduce((total, [a, b]) => total + Math.max(0, Math.min(b, span[1]) - Math.max(a, span[0])), 0);
}

/**
 * The parts of the time a person really worked that are not recorded yet (owner, 17 Dec 2026): they enter their whole
 * time for the day and only these parts are sent, so no hour is ever counted twice.
 */
export function missingSpans(want: Span, recorded: readonly Span[]): Span[] {
  const parts: Span[] = [];
  let at = want[0];
  for (const [a, b] of mergeSpans(recorded)) {
    if (b <= at || a >= want[1]) continue;
    if (a > at) parts.push([at, a]);
    at = Math.max(at, b);
    if (at >= want[1]) break;
  }
  if (at < want[1]) parts.push([at, want[1]]);
  return parts;
}
