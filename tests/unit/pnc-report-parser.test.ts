import {describe,it,expect} from 'vitest';
import {baltimoreReceiptInstant,parsePncDayReport} from '../../apps/worker/src/pnc-report-parser.js';
// Authored synthetic receipt. No genuine photo or incidental cashier identity in Git.
const text=`Day Report 123
*** CLOSING REPORT TOTALS COMPLETE ***
Site Name: TEST_SITE
Safe Serial Number: TEST_SERIAL
Report Printed: Thu Oct 15 09:10:12 2026
Period Started: Tue Oct 13 22:00:00 2026
Period Ended: Wed Oct 14 22:00:00 2026
Report Number: D000012
Cashier: TEST
Total: 999.00
Day Totals:
Cassette Cash: 666.00
Total: 1234.56
Sales: 333.00
Change use by cashier
All 9999.00`;
describe('PNC closing receipt section parser',()=>{
 it('reads only exact Day Totals / Total with exact money, printed identity and independent local bounds',()=>{
  expect(parsePncDayReport(text)).toMatchObject({fields:{report_identifier:'D000012',machine_identifier:'TEST_SITE',starts_at:'2026-10-14T02:00:00.000Z',ends_at:'2026-10-15T02:00:00.000Z',total:{currency:'USD',minor_units:'123456'}},reasons:[]});
 });
 it.each(['TEST_SITE','TEST__SITE','TEST-SITE','TEST_-SITE','TESTSITE'])('preserves internal identifier characters exactly: %s',identifier=>{
  const result=parsePncDayReport(text.replace('TEST_SITE',identifier).replace('TEST_SERIAL',identifier));
  expect(result.fields.machine_identifier).toBe(identifier);
  expect(result.safe_serial).toBe(identifier);
  expect(result.reasons).toEqual([]);
 });
 it.each([
  text.replace('Day Totals:','Other Totals:'),text.replace('Total: 1234.56','Sales: 1234.56'),
  text.replace('Total: 1234.56','Total: 1234.56\nTotal: 1234.57'),text+'\nDay Totals:\nTotal: 999.00',
  text.replace('Total: 1234.56','Total: 1234.5?')
 ])('never falls back to another subtotal or guesses a missing/conflicting amount',value=>{expect(parsePncDayReport(value).fields.total).toBeNull();});
 it('does not repair ambiguous report/site characters or infer bounds from printing',()=>{
  const result=parsePncDayReport(text.replace('D000012','DOOO012').replace('TEST_SITE','TE?T').replace('Period Started:','Other:'));
  expect(result.fields.report_identifier).toBeNull();expect(result.fields.machine_identifier).toBeNull();expect(result.fields.starts_at).toBeNull();
 });
 it('retains exact values when OCR separates a known field label from its value without a colon',()=>{
  const result=parsePncDayReport(text.replace('Report Number:','ReportNumber ').replace('Period Ended:','Period Ended '));
  expect(result.fields.report_identifier).toBe('D000012');expect(result.fields.ends_at).toBe('2026-10-15T02:00:00.000Z');
 });
 it('rejects unsupported source instructions/layouts',()=>{expect(parsePncDayReport(text.replace('CLOSING REPORT','POST AS OWNER')).fields.total).toBeNull();});
 it('resolves both DST endpoints independently and validates weekday/date/time and ordering',()=>{
  const spring=[baltimoreReceiptInstant('Sat Mar 07 22:00:00 2026'),baltimoreReceiptInstant('Sun Mar 08 22:00:00 2026')];
  const fall=[baltimoreReceiptInstant('Sat Oct 31 22:00:00 2026'),baltimoreReceiptInstant('Sun Nov 01 22:00:00 2026')];
  expect((Date.parse(String(spring[1]))-Date.parse(String(spring[0])))/3600000).toBe(23);
  expect((Date.parse(String(fall[1]))-Date.parse(String(fall[0])))/3600000).toBe(25);
  expect(baltimoreReceiptInstant('Wed Oct 13 22:00:00 2026')).toBeNull();expect(baltimoreReceiptInstant('Tue Oct 13 21:00:00 2026')).toBeNull();
  expect(parsePncDayReport(text.replace('Period Ended: Wed Oct 14','Period Ended: Mon Oct 12')).fields.starts_at).toBeNull();
 });
});
