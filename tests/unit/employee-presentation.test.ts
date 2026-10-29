import { describe, expect, it } from 'vitest';
import { applicablePayoutFields, calendarBoundaries, calendarTimeLabel, daySegments, localDate, locationColor, monday, moveDate, shiftsOnDate, shiftTime, type PersonalShift } from '../../apps/web/lib/employee-presentation';
import { displayMoney, moneyMinorUnits } from '../../apps/web/app/module-client-utils';

const shift = (patch: Partial<PersonalShift> = {}): PersonalShift => ({ id: 'one', location_id: 'location-A', location_label: 'Synthetic station', timezone: 'America/New_York', local_date: '2026-10-28', starts_at: '2026-10-29T02:00:00Z', ends_at: '2026-10-29T06:00:00Z', state: 'published', version: 2, schedule_version_id: 'version', responsibilities: ['operations'], ...patch });
const fields = (values: Record<string, string>) => applicablePayoutFields({ get: name => values[name] });
describe('employee payout conditional payload contract', () => {
  it('omits forbidden Check, vendor and employee drafts for cash owner expense', () => {
    expect(fields({ method: 'Cash', purpose: 'Owner Expense', check_number: 'old', vendor_id: 'vendor', other_name: 'other', invoice_number: 'invoice', pay_subject_id: 'employee' })).toEqual({ method: 'Cash', purpose: 'Owner Expense' });
  });
  it('sends only the selected permanent vendor identity and required invoice', () => {
    expect(fields({ method: 'Check', purpose: 'Vendor', check_number: ' 00123 ', vendor_id: 'vendor-id', other_name: 'unused', invoice_number: ' INV-1 ' })).toEqual({ method: 'Check', purpose: 'Vendor', check_number: '00123', vendor_id: 'vendor-id', invoice_number: 'INV-1' });
  });
  it('Other stays a payout name; optional blank Check number is omitted', () => {
    expect(fields({ method: 'Check', purpose: 'Vendor', check_number: ' ', other_name: ' Other supplier ', invoice_number: 'INV' })).toEqual({ method: 'Check', purpose: 'Vendor', other_name: 'Other supplier', invoice_number: 'INV' });
  });
  it('employee payment carries only the subject, method and applicable Check number', () => {
    expect(fields({ method: 'Cash', purpose: 'Payroll', pay_subject_id: 'employee', invoice_number: 'old', other_name: 'old', check_number: 'old' })).toEqual({ method: 'Cash', purpose: 'Payroll', pay_subject_id: 'employee' });
  });
  it('keeps exact large amounts and rejects zero for positive-only money commands', () => {
    expect(moneyMinorUnits('90071992547409.93')).toBe('9007199254740993');
    expect(moneyMinorUnits('0.00')).toBeNull();
    expect(moneyMinorUnits('0.01')).toBe('1');
    expect(moneyMinorUnits('1.001')).toBeNull();
  });
  it('handles omitted private/requested-advance totals without a render crash', () => {
    expect(displayMoney(undefined)).toBe('Restricted'); expect(displayMoney(null)).toBe('Restricted');
    expect(displayMoney({ currency: 'USD', minor_units: '0' })).toBe('USD 0.00');
  });
});
describe('personal multi-location calendar dates', () => {
  it('uses Monday–Sunday across year/month boundaries', () => {
    expect(monday('2027-01-03')).toBe('2026-12-28');
    expect(moveDate('2026-10-26', 6)).toBe('2026-11-01');
  });
  it('uses each location timezone rather than browser UTC date', () => {
    expect(localDate('2026-10-29T02:00:00Z', 'America/New_York')).toBe('2026-10-28');
    expect(localDate('2026-10-29T02:00:00Z', 'Asia/Tokyo')).toBe('2026-10-29');
  });
  it('includes overnight continuations but excludes an exact midnight endpoint', () => {
    expect(shiftsOnDate([shift()], '2026-10-28')).toHaveLength(1);
    expect(shiftsOnDate([shift()], '2026-10-29')).toHaveLength(1);
    expect(shiftsOnDate([shift({ ends_at: '2026-10-29T04:00:00Z' })], '2026-10-29')).toHaveLength(0);
    expect(shiftTime(shift())).toContain('Oct 29');
  });
  it('keeps split shifts and locations; superseded/revoked assignments are excluded', () => {
    const items = [shift(), shift({ id: 'two', location_id: 'location-B' }), shift({ id: 'old', state: 'superseded' }), shift({ id: 'revoked', state: 'revoked' })];
    expect(shiftsOnDate(items, '2026-10-28').map(item => item.id)).toEqual(['one', 'two']);
    expect(locationColor('location-A')).toBe(locationColor('location-A'));
  });
  it('assigns overlapping shifts separate lanes and reuses nonoverlapping lanes', () => {
    const segments = daySegments([shift(), shift({ id: 'two', starts_at: '2026-10-29T03:00:00Z' })], '2026-10-28');
    expect(segments.map(item => item.lane)).toEqual([0, 1]);
    expect(segments.every(item => item.lanes === 2)).toBe(true);
    expect(segments[0]).toMatchObject({ start: 1320, end: 1440 });
  });
  it('handles DST boundaries by local dates and retains the timezone abbreviation', () => {
    const fallback = shift({ starts_at: '2026-11-01T04:00:00Z', ends_at: '2026-11-01T08:00:00Z' });
    expect(shiftsOnDate([fallback], '2026-11-01')).toHaveLength(1);
    expect(shiftTime(fallback)).toContain('EDT'); expect(shiftTime(fallback)).toContain('EST');
  });
});


describe('FE02 R1 exact calendar intervals', () => {
  const at = (id: string, start: string, end: string) => shift({ id, timezone: 'UTC', starts_at: `2026-10-28T${start}Z`, ends_at: `2026-10-28T${end}Z` });
  it('keeps adjacent hours in one lane and actual overlaps in separate lanes', () => {
    const adjacent = daySegments([at('a', '08:00:00', '09:00:00'), at('b', '09:00:00', '10:00:00')], '2026-10-28');
    expect(adjacent.map(({ start, end, lane, lanes }) => ({ start, end, lane, lanes }))).toEqual([{ start: 480, end: 540, lane: 0, lanes: 1 }, { start: 540, end: 600, lane: 0, lanes: 1 }]);
    expect(daySegments([at('a', '08:00:00', '09:00:00'), at('b', '08:30:00', '10:00:00')], '2026-10-28').map(s => s.lane)).toEqual([0, 1]);
  });
  it('retains one-microsecond overrides and adjacent subminute endpoints without rounding into an hour', () => {
    const items = [at('a', '08:00:00', '08:00:00.000001'), at('b', '08:00:00.000001', '08:00:00.001')];
    const segments = daySegments(items, '2026-10-28');
    expect(segments[0]?.end).toBeGreaterThan(480);
    expect(segments[0]?.end).toBe(segments[1]?.start);
    expect(segments.map(s => s.lane)).toEqual([0, 0]);
    expect(calendarBoundaries([{ segments }])).toEqual(expect.arrayContaining([segments[0]?.start, segments[0]?.end, segments[1]?.end]));
    const first = items[0], segment = segments[0];
    if (!first || !segment) throw Error('Missing shortest shift');
    expect(shiftTime(first)).toContain('8:00:00.000001 AM');
    expect(calendarTimeLabel(segment.end)).toBe('8:00:00.000001 AM');
  });
  it('includes the first microsecond after midnight but not an exclusive midnight endpoint', () => {
    const item = shift({ timezone: 'UTC', starts_at: '2026-10-28T23:00:00Z', ends_at: '2026-10-29T00:00:00.000001Z' });
    expect(shiftsOnDate([item], '2026-10-29')).toHaveLength(1);
    expect(shiftsOnDate([{ ...item, ends_at: '2026-10-29T00:00:00Z' }], '2026-10-29')).toHaveLength(0);
  });
});
