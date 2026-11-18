import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import type SharpType from 'sharp';
import { claudePncImageAdapter, PNC_AI_MODEL, readingAsReceiptText, receiptTiles } from '../../apps/worker/src/pnc-ai-reader.js';
import type { PncImageAdapter } from '../../apps/worker/src/pnc-local-ocr.js';
import { parsePncDayReport as parse } from '../../apps/worker/src/pnc-report-parser.js';
// sharp is a worker dependency; load it from there.
const sharp = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('sharp') as typeof SharpType;

// Owner, 17 Nov 2026: what Claude Haiku 5.5 should transcribe from the owner's real PNC receipt photos.
// The values are copied from the photos the owner sent; the parser must accept every one of them.
const samples = [
  { site: 'BELC2', serial: 'UG27867', start: 'Thu Oct 29 22:00:00 2026', end: 'Fri Oct 30 22:00:00 2026', report: 'D002698', cashiers: [['AHMED', '1400.00'], ['TAZ', '6550.00']], day: '7950.00', from: '2026-10-30T02:00:00.000Z' },
  { site: 'BELC2', serial: 'UG27867', start: 'Sun Nov 01 22:00:00 2026', end: 'Mon Nov 02 22:00:00 2026', report: 'D002701', cashiers: [['AHMED', '1050.00'], ['TAZ', '9580.00']], day: '10630.00', from: '2026-11-02T03:00:00.000Z' },
  { site: 'BELC2', serial: 'UG27867', start: 'Thu Nov 05 22:00:00 2026', end: 'Fri Nov 06 22:00:00 2026', report: 'D002706', cashiers: [['AHMED', '167.00'], ['TAZ', '4449.00']], day: '4616.00', from: '2026-11-06T03:00:00.000Z' },
  { site: 'BELC2', serial: 'UG27867', start: 'Mon Nov 09 22:00:00 2026', end: 'Tue Nov 10 22:00:00 2026', report: 'D002710', cashiers: [['AHMED', '858.00'], ['TAZ', '4271.00']], day: '5129.00', from: '2026-11-10T03:00:00.000Z' },
  { site: 'BELC2', serial: 'UG27867', start: 'Tue Nov 10 22:00:00 2026', end: 'Wed Nov 11 22:00:00 2026', report: 'D002712', cashiers: [['AHMED', '750.00'], ['TAZ', '4537.00']], day: '5287.00', from: '2026-11-11T03:00:00.000Z' },
  { site: 'BELC2', serial: 'UG27867', start: 'Wed Nov 11 22:00:00 2026', end: 'Thu Nov 12 22:00:00 2026', report: 'D002713', cashiers: [['AHMED', '550.00'], ['TAZ', '3494.00']], day: '4044.00', from: '2026-11-12T03:00:00.000Z' },
  { site: 'BELC2', serial: 'UG27867', start: 'Thu Nov 12 22:00:00 2026', end: 'Fri Nov 13 22:00:00 2026', report: 'D002714', cashiers: [['AHMED', '1960.00'], ['TAZ', '4661.00']], day: '6621.00', from: '2026-11-13T03:00:00.000Z' },
  { site: 'GMXX6', serial: 'UG27796', start: 'Mon Oct 12 22:00:00 2026', end: 'Tue Oct 13 22:00:00 2026', report: 'D002679', cashiers: [['ABDUL', '1640.00'], ['BISH', '200.00']], day: '1840.00', from: '2026-10-13T02:00:00.000Z' },
  { site: 'GMXX6', serial: 'UG27796', start: 'Tue Oct 13 22:00:00 2026', end: 'Wed Oct 14 22:00:00 2026', report: 'D002681', cashiers: [['ABDUL', '1590.00'], ['BISH', '470.00']], day: '2060.00', from: '2026-10-14T02:00:00.000Z' }
] as const;
const reading = (s: (typeof samples)[number]) => ({
  is_closing_report: true, site_name: s.site, safe_serial_number: s.serial, period_started: s.start, period_ended: s.end,
  report_number: s.report, cashiers: s.cashiers.map(([name, total]) => ({ name, total })), day_total: s.day
});
const cents = (amount: string) => String(Math.round(Number(amount) * 100));
async function photo(width = 1200, height = 3000) {
  return sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).jpeg().toBuffer();
}
const reply = (input: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(
  { content: [{ type: 'tool_use', name: 'pnc_day_report', input }] }), { status }));

describe('PNC receipts read by Claude Haiku 5.5', () => {
  for (const sample of samples) {
    it(`accepts the owner's ${sample.site} receipt ${sample.report}`, async () => {
      const fetch = reply(reading(sample));
      const adapter = claudePncImageAdapter({ apiKey: 'sk-ant-test-0123456789abcdefghij', fetch });
      const out = await adapter.extract(await photo(), 'image/jpeg', new AbortController().signal);
      expect(out.reasons).toEqual([]);
      expect(out.fields).toMatchObject({ report_identifier: sample.report, machine_identifier: sample.site, starts_at: sample.from, total: { currency: 'USD', minor_units: cents(sample.day) } });
      expect(out.safe_serial).toBe(sample.serial);
      expect(out.cashiers).toEqual(sample.cashiers.map(([name, total]) => ({ name, minor_units: cents(total) })));
      expect(out.provenance).toMatchObject({ engine: 'anthropic-claude', engine_version: PNC_AI_MODEL });
      const request = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body));
      expect(request.model).toBe('claude-haiku-5-5');
      expect(request.tool_choice).toEqual({ type: 'tool', name: 'pnc_day_report' });
      expect(request).not.toHaveProperty('temperature'); // Haiku 5.5 refuses it (live check, 18 Nov 2026)
      expect(request.messages[0].content.filter((part: { type: string }) => part.type === 'image')).toHaveLength(3);
    });
  }

  it('never adds up or guesses: unreadable or inconsistent values stay unread', () => {
    const base = reading(samples[0]);
    expect(readingAsReceiptText({ ...base, day_total: null })).not.toMatch(/Day Totals:\nTotal/u);
    const missing = claudeParse({ ...base, day_total: null });
    expect(missing.reasons).toContain('unreadable_total');
    // Cashiers that do not add up to the day total are dropped; the day total itself is kept.
    const wrong = claudeParse({ ...base, cashiers: [{ name: 'AHMED', total: '1400.00' }, { name: 'TAZ', total: '6500.00' }] });
    expect(wrong.cashiers).toEqual([]);
    expect(wrong.fields.total).toMatchObject({ minor_units: '795000' });
    // Not a closing report: no field is trusted.
    expect(claudeParse({ ...base, is_closing_report: false }).fields.total).toBeNull();
    // A value with a line break cannot inject extra receipt lines.
    expect(readingAsReceiptText({ ...base, site_name: 'BELC2\nReport Number: D999999' })).not.toContain('D999999');
  });

  it('uses the local reader when the Claude API fails, and never logs the key', async () => {
    const local: PncImageAdapter = { kind: 'local_image', extract: vi.fn(async () => ({ fields: {} as never, field_evidence: [], safe_serial: null, raw_text: 'local', reasons: ['local'] })) };
    const log = vi.fn();
    const adapter = claudePncImageAdapter({ apiKey: 'sk-ant-secret-0123456789abcdefghij', fallback: local, fetch: reply({}, 529), log });
    const out = await adapter.extract(await photo(), 'image/jpeg', new AbortController().signal);
    expect(out.raw_text).toBe('local');
    expect(JSON.stringify(log.mock.calls)).not.toContain('sk-ant-secret');
  });

  it('cuts a tall photo into the whole picture plus overlapping halves within 1568 px', async () => {
    const tiles = await receiptTiles(await photo(1500, 4000));
    expect(tiles).toHaveLength(3);
    for (const tile of tiles) {
      const meta = await sharp(Buffer.from(tile, 'base64')).metadata();
      expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(1568);
    }
  });
});

function claudeParse(input: Record<string, unknown>) {
  return parse(readingAsReceiptText(input));
}
