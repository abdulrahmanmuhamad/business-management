import type { CalendarListDay, CalendarSpot } from '@bm/database';
import { moveDate, monday } from './employee-presentation';

export type CalendarViewMode = 'week' | 'month';

function clockText(value: string): string {
  const [h, m] = value.split(':').map(Number);
  const hour = h ?? 0;
  return `${hour % 12 === 0 ? 12 : hour % 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${hour < 12 ? 'AM' : 'PM'}`;
}

export function shiftSpan(shift: { readonly start: string; readonly end: string }): string {
  return `${clockText(shift.start)} – ${clockText(shift.end)}`;
}

/** Spots that still need someone: inside the needed count, nobody published and no draft putting someone there. */
export function isMissing(spot: CalendarSpot): boolean {
  if (spot.beyond_needed) return false;
  if (spot.draft?.action === 'assign') return false;
  return spot.draft?.action === 'clear' || spot.published === null;
}

export function missingCount(day: CalendarListDay): number {
  return day.shifts.reduce((total, shift) => total + shift.spots.filter(isMissing).length, 0);
}

export function visibleRange(view: CalendarViewMode, anchor: string): { readonly from: string; readonly through: string } {
  if (view === 'week') { const from = monday(anchor); return { from, through: moveDate(from, 6) }; }
  const first = `${anchor.slice(0, 7)}-01`;
  const next = new Date(Date.UTC(Number(anchor.slice(0, 4)), Number(anchor.slice(5, 7)), 1));
  const last = moveDate(next.toISOString().slice(0, 10), -1);
  return { from: monday(first), through: moveDate(monday(last), 6) };
}

export function shiftMonth(anchor: string, delta: number): string {
  return new Date(Date.UTC(Number(anchor.slice(0, 4)), Number(anchor.slice(5, 7)) - 1 + delta, 1)).toISOString().slice(0, 10);
}


/**
 * What "Copy last week" and "Fill month from this week" send. Copy last week copies the week before the one
 * in view onto it. Fill month copies the week in view onto every following week that starts in the same month
 * (null when there is none).
 */
export function copyPlan(kind: 'week' | 'month', anchor: string): { source_from: string; source_days: 7; target_from: string; repeat: number } | null {
  const week = monday(anchor);
  if (kind === 'week') return { source_from: moveDate(week, -7), source_days: 7, target_from: week, repeat: 1 };
  const lastOfMonth = moveDate(shiftMonth(anchor, 1), -1);
  const target = moveDate(week, 7);
  if (target > lastOfMonth) return null;
  let repeat = 0;
  for (let start = target; start <= lastOfMonth; start = moveDate(start, 7)) repeat += 1;
  return { source_from: week, source_days: 7, target_from: target, repeat };
}

/** Every spot on the day that has a pending draft, as the items a "Publish day" sends. */
export function draftSpots(day: CalendarListDay): { date: string; position: number; spot: number }[] {
  return day.shifts.flatMap((shift) => shift.spots.filter((spot) => spot.draft !== null)
    .map((spot) => ({ date: day.local_date, position: shift.position, spot: spot.spot })));
}

export const dutyLabel: Record<string, string> = { pos_report: 'POS report', pnc_report: 'PNC report' };

/** "POS report, PNC report", or "none" for a shift with no report duty. */
export function dutiesText(duties: readonly string[]): string {
  return duties.length === 0 ? 'none' : [...duties].sort().map((duty) => dutyLabel[duty] ?? duty).join(', ');
}
