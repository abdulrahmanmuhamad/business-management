import { describe, expect, it } from 'vitest';
import { csvPlain, csvText } from '../../apps/web/lib/csv-text';

// Audit SEC209-01: text people type never runs as a spreadsheet formula in a downloaded CSV.
describe('csvText', () => {
  it.each(['=1+1', '+SUM(A1)', '-2+3', '@cmd', ' =HYPERLINK("x")', '\t=1', "'already"])('neutralizes %j', (value) => {
    expect(csvText(value).startsWith(`"'`)).toBe(true);
  });
  it('keeps ordinary text and quotes', () => {
    expect(csvText('Ahmed "Al" Saleh')).toBe('"Ahmed ""Al"" Saleh"');
    expect(csvText('')).toBe('""');
  });
  it('leaves numbers to csvPlain, so a negative amount stays a number', () => {
    expect(csvPlain('-40.00')).toBe('-40.00');
    expect(csvPlain('1,200')).toBe('"1,200"');
  });
});
