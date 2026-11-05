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

