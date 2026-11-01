import { describe, expect, it } from 'vitest';
import { authorizedWorkBreaks, editedWorkInstant, workInstantInput } from '../../apps/web/lib/work-record-edit';

describe('exact work record editing', () => {
  const zone = 'America/New_York';
  it('displays location wall time and preserves the original precision and offset', () => {
    const original = '2026-10-06T10:15:12.123456+00:00';
    expect(workInstantInput(original, zone)).toBe('2026-10-06T06:15:12.123');
    expect(editedWorkInstant('2026-10-06T06:15:12.123', original, zone)).toBe(original);
    expect(editedWorkInstant('2026-10-06T06:15', '2026-10-06T10:15:00+00:00', zone)).toBe('2026-10-06T10:15:00+00:00');
  });
  it('resolves deliberate edits and overnight dates independently of browser timezone', () => {
    expect(editedWorkInstant('2026-10-06T06:20:12.123456', undefined, zone)).toBe('2026-10-06T10:20:12.123456Z');
    expect(editedWorkInstant('2026-10-07T00:30', undefined, zone)).toBe('2026-10-07T04:30:00Z');
    expect(editedWorkInstant('2026-03-08T03:30', undefined, zone)).toBe('2026-03-08T07:30:00Z');
  });
  it('rejects changed DST folds and gaps but preserves either original fold instant', () => {
    expect(() => editedWorkInstant('2026-03-08T02:30', undefined, zone)).toThrow('nonexistent');
    expect(() => editedWorkInstant('2026-11-01T01:30', undefined, zone)).toThrow('ambiguous');
    for (const original of ['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z']) {
      expect(editedWorkInstant('2026-11-01T01:30', original, zone)).toBe(original);
    }
  });
  it('never substitutes an empty list for a missing or partial projection', () => {
    expect(authorizedWorkBreaks([])).toEqual([]);
    expect(() => authorizedWorkBreaks(undefined)).toThrow('complete authorized break list');
    expect(() => authorizedWorkBreaks([{ starts_at: '2026-10-06T11:00:00Z' }])).toThrow();
    expect(() => workInstantInput('2026-10-06T06:15', zone)).toThrow();
    expect(() => workInstantInput('2026-10-06T10:15:00Z', '')).toThrow('timezone');
  });
});
