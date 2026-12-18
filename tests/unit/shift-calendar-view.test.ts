import { describe, expect, it } from 'vitest';
import type { CalendarListDay, CalendarSpot } from '@bm/database';
import { clockLabel, copyPlan, draftSpots, dutiesText, hoursLabel, initials, isMissing, minutesBetween, missingCount, shiftMonth, shiftSpan, visibleRange } from '../../apps/web/lib/shift-calendar-view';

const spot = (extra: Partial<CalendarSpot> = {}): CalendarSpot => ({ spot: 1, beyond_needed: false, published: null, draft: null, ...extra });
const person = { assignment_id: 'a', employee_location_assignment_id: 'e', overlap_approved: false };

describe('shift calendar view helpers', () => {
  it('flags empty needed spots as missing', () => {
    expect(isMissing(spot())).toBe(true);
    expect(isMissing(spot({ published: person }))).toBe(false);
    expect(isMissing(spot({ draft: { action: 'assign', employee_location_assignment_id: 'e' } }))).toBe(false);
    expect(isMissing(spot({ published: person, draft: { action: 'clear', employee_location_assignment_id: null } }))).toBe(true);
    expect(isMissing(spot({ beyond_needed: true, published: person }))).toBe(false);
  });

  it('counts missing spots across a day', () => {
    const shift = { position: 1, label: 'Morning', start: '06:00', end: '18:00', end_day_offset: 0, default_staff_needed: 2, staff_needed: 2, overridden: false, override_reason: null, duties: [], locked: false, spots: [spot(), spot({ spot: 2, published: person })] } as CalendarListDay['shifts'][number];
    expect(missingCount({ local_date: '2026-11-09', shifts: [shift, shift], unmanaged: [] })).toBe(2);
  });

  it('formats shift spans in 12 hour time', () => {
    expect(shiftSpan({ start: '06:00', end: '18:00' })).toBe('6 AM – 6 PM');
    expect(shiftSpan({ start: '00:00', end: '12:30' })).toBe('12 AM – 12:30 PM');
  });

  it('computes visible week and month ranges starting on Monday', () => {
    expect(visibleRange('week', '2026-11-04')).toEqual({ from: '2026-11-02', through: '2026-11-08' });
    expect(visibleRange('month', '2026-11-04')).toEqual({ from: '2026-10-26', through: '2026-12-06' });
    expect(visibleRange('month', '2026-02-10')).toEqual({ from: '2026-01-26', through: '2026-03-01' });
  });

  it('moves between months from any day', () => {
    expect(shiftMonth('2026-11-30', 1)).toBe('2026-12-01');
    expect(shiftMonth('2026-01-15', -1)).toBe('2025-12-01');
  });
});

describe('bulk copy plans', () => {
  it('copy last week copies the previous week onto the week in view', () => {
    expect(copyPlan('week', '2026-11-04')).toEqual({ source_from: '2026-10-26', source_days: 7, target_from: '2026-11-02', repeat: 1 });
  });
  it('fill month repeats the week in view over the following weeks that start in the month', () => {
    expect(copyPlan('month', '2026-11-04')).toEqual({ source_from: '2026-11-02', source_days: 7, target_from: '2026-11-09', repeat: 4 });
    expect(copyPlan('month', '2026-11-30')).toBeNull();
  });
});

describe('publish day and duties', () => {
  it('lists only the spots with drafts on a day', () => {
    const day = { local_date: '2026-11-09', unmanaged: [], shifts: [
      { position: 1, spots: [spot(), spot({ spot: 2, draft: { action: 'assign', employee_location_assignment_id: 'e' } })] },
      { position: 2, spots: [spot({ draft: { action: 'clear', employee_location_assignment_id: null } })] }
    ] } as unknown as CalendarListDay;
    expect(draftSpots(day)).toEqual([{ date: '2026-11-09', position: 1, spot: 2 }, { date: '2026-11-09', position: 2, spot: 1 }]);
  });
  it('words report duties plainly', () => {
    expect(dutiesText([])).toBe('none');
    expect(dutiesText(['pos_report', 'pnc_report'])).toBe('PNC report, POS report');
  });
});

describe('schedule redesign helpers (owner, 18 Dec 2026)', () => {
  it('counts minutes for minute and second local times, and overnight', () => {
    expect(minutesBetween('2026-12-21T09:00', '2026-12-21T13:00')).toBe(240);
    expect(minutesBetween('2026-12-21T09:00:00', '2026-12-21T13:30:00')).toBe(270);
    expect(minutesBetween('2026-12-21T23:00:00', '2026-12-22T01:00:00')).toBe(120);
    expect(minutesBetween('', '')).toBe(0);
  });
  it('labels clocks, hours and initials', () => {
    expect(clockLabel('2026-12-21T00:15:00')).toBe('12:15 AM');
    expect(clockLabel('13:05')).toBe('1:05 PM');
    expect(initials('Hesham Ali Saleh')).toBe('HS');
    expect(initials('  ')).toBe('?');
    expect(typeof hoursLabel(270)).toBe('string');
  });
});
