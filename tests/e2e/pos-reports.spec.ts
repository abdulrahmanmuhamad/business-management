import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  applyLocationOperationsPreset, claimPosReading, createDatabasePool, createScheduleVersion, failPosReading, publishScheduleVersion, setCalendarPattern,
  savePosSetup, settlePosReading, type PosReading
} from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';

// Owner, 18 Nov 2026: POS day reports and shift tills replace the old POS page (migration 160). The photo reader
// (Claude Haiku 5.5) does not run in tests: the test settles what it would return, through the worker's own functions.
const worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
test.afterAll(async () => { await worker.end(); });

async function closeFixture(contexts: readonly BrowserContext[], pool: ReturnType<typeof runtimePool>) {
  const results = await Promise.allSettled([...contexts.map(context => context.close()), pool.end()]);
  const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, 'POS browser fixture cleanup failed.');
}
const half = (ms: number) => Math.floor(ms / 1_800_000) * 1_800_000;
const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);

async function photo(page: Page, text: string) {
  return Buffer.from(await page.evaluate(async (label) => {
    const canvas = document.createElement('canvas'); canvas.width = 300; canvas.height = 600;
    const paint = canvas.getContext('2d'); if (paint === null) throw new Error('No canvas');
    paint.fillStyle = '#fbfbf8'; paint.fillRect(0, 0, 300, 600); paint.fillStyle = '#222'; paint.font = '22px monospace'; paint.fillText(label, 20, 60);
    const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.8); });
    if (blob === null) throw new Error('No JPEG');
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, text));
}
/** What the reader would return for the report waiting at this store. */
async function read(target: HttpTenant, kind: 'day' | 'till', reading: PosReading) {
  const inspect = inspectionPool();
  try {
    await expect.poll(async () => Number((await inspect.query<{ n: string }>("SELECT count(*) AS n FROM bm.pos_docs WHERE tenant_id=$1 AND kind=$2 AND read_state='reading' AND is_current",
      [target.tenantId, kind])).rows[0]?.n ?? 0)).toBeGreaterThan(0);
    const doc = (await inspect.query<{ id: string }>("SELECT id FROM bm.pos_docs WHERE tenant_id=$1 AND kind=$2 AND read_state='reading' AND is_current ORDER BY submitted_at DESC LIMIT 1",
      [target.tenantId, kind])).rows[0]?.id;
    for (let i = 0; i < 50; i++) {
      const claim = await claimPosReading(worker, 30);
      if (claim.status !== 'claimed') throw new Error('nothing to read');
      if (claim.doc_id !== doc) { await failPosReading(worker, claim.doc_id, claim.token); continue; }
      await settlePosReading(worker, claim.doc_id, claim.token, reading);
      return;
    }
    throw new Error('report never claimed');
  } finally { await inspect.end(); }
}
const dayReading: PosReading = { ok: true, problem: null, paper_date: null, period: 'PERIOD FROM 11/15 11:58 PM TO 11/16 11:52 PM', values: {
  total_sales: 1571882, fuel_sales: 1371680, merch_sales: 196010, taxes: 4192, discounts: null, payment_out: 496400,
  grades: [{ name: 'UNLD-1', grade: 'regular', gallons: '3375.268', cents: 1148685 }, { name: 'PREM', grade: 'premium', gallons: '549.181', cents: 222995 }] } };
const tillReading: PosReading = { ok: true, problem: null, paper_date: null, period: null, values: {
  sales: 331220, tax: 1304, total_sales: 332524, fuel_sales: 244434, merch_sales: 88090, short_over: -2452 } };

test('Day report and shift tills: sent, read, checked, flagged and fixed; set up in Operational setup', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'POS [full managers]'), location = target.locations[0];
  // The shift starts an hour ago, but never on the previous (UTC) day: the shift pattern saved below starts today, so
  // a shift that began yesterday has no pattern shift and shows as "Shift" (the main-branch run of 24 Nov failed so,
  // just after midnight UTC).
  const now = Date.now(), midnight = Math.floor(now / 86_400_000) * 86_400_000;
  const start = Math.max(half(now - 3_600_000), midnight), end = start + 4 * 3_600_000;
  const people: HttpActor[] = [];
  for (const name of ['Sam', 'Moataz']) {
    const actor = await createTenantActor(pool, target, 'employee', [location], name);
    await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: actor.membershipId ?? '', kind: 'employee',
      includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: crypto.randomUUID() });
    people.push(actor);
  }
  const [sam, moataz] = people as [HttpActor, HttpActor];
  const manager = await createTenantActor(pool, target, 'manager', [location], 'Mona');
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'POS shifts', idempotencyKey: crypto.randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: crypto.randomUUID(),
    assignments: [[sam, ['pos_report']], [moataz, []]].map(([who, duties]) => ({ employeeLocationId: (who as HttpActor).employeeLocationIds[0] ?? '',
      localDate: new Date(start).toISOString().slice(0, 10), localStartAt: new Date(start).toISOString().slice(0, 19), localEndAt: new Date(end).toISOString().slice(0, 19),
      resolvedStartAt: new Date(start).toISOString(), resolvedEndAt: new Date(end).toISOString(), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0,
      responsibilities: duties as string[], overlapApproved: false })) });
  // Shift pattern (set after the shifts are published; the old schedule builder refuses a store with a pattern): the Day shift starts when the published shift starts; the Night shift covers the rest of the day.
  await setCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: location, effectiveFrom: new Date(now).toISOString().slice(0, 10), expectedVersion: 0,
    shifts: [{ label: 'Day shift', start: hhmm(start), end: hhmm(start + 12 * 3_600_000), staff_needed: 2, duties: [] },
      { label: 'Night shift', start: hhmm(start + 12 * 3_600_000), end: hhmm(start), staff_needed: 1, duties: ['pos_report'] }] });
  const phone = { viewport: { width: 390, height: 844 } };
  const contexts: BrowserContext[] = [];
  const openPage = async (actor: HttpActor) => {
    const context = await actorContext(browser, actor);
    contexts.push(context);
    return context.newPage();
  };
  try {
    const owner = await openPage(target.owner);
    const samPage = await openPage(sam), moatazPage = await openPage(moataz);
    const monaPage = await openPage(manager);
    for (const page of [samPage, moatazPage, monaPage]) await page.setViewportSize(phone.viewport);
    // Operational setup: POS till on, two registers on the Day shift, alert above $20.
    await owner.goto(`/administration?location=${location}`);
    const setup = owner.getByRole('region', { name: /^POS reports ·/u });
    await expect(setup.getByText('Always on. Sent by whoever has “Sends the POS report” ticked')).toBeVisible();
    await setup.getByLabel('POS till (shift summary)').check();
    const day = setup.getByRole('group', { name: 'Day shift registers' });
    await day.getByRole('button', { name: '+ Add a register' }).click();
    await day.getByRole('button', { name: '+ Add a register' }).click();
    await day.getByLabel('Day shift register 1 POS number').fill('1');
    await expect(day.getByLabel('Day shift register 2 required or optional')).toHaveValue('optional');
    await setup.getByLabel(/Short \/ over alert/u).fill('20.00');
    await setup.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(setup.getByRole('status')).toHaveText('Saved.');
    await expect(setup.getByTestId('last-change-pos_setup')).toContainText('POS [full managers] owner (owner)');

    // The closer sends the day report; no "Who sees this" note for employees.
    await samPage.goto(`/pos?location=${location}`);
    await expect(samPage.getByRole('navigation', { name: 'POS reports' }).getByRole('button')).toHaveText(['Day report', 'Shift tills']);
    await expect(samPage.getByText('Who sees this:')).toHaveCount(0);
    await expect(samPage.getByText('You close tonight. Take photos of the whole day report. A long receipt usually needs 2–3 photos.')).toBeVisible();
    await expect(samPage.getByText('Add photo')).toBeVisible();
    await expect(samPage.getByRole('button', { name: 'Read the report' })).toBeDisabled();
    await samPage.getByLabel('Day report: choose photos').setInputFiles([{ name: 'top.jpg', mimeType: 'image/jpeg', buffer: await photo(samPage, 'CLOSE Day REPORT top') },
      { name: 'bottom.jpg', mimeType: 'image/jpeg', buffer: await photo(samPage, 'CLOSE Day REPORT bottom') }]);
    await expect(samPage.getByRole('status').filter({ hasText: '✓ Ready' })).toHaveCount(2, { timeout: 60_000 });
    await samPage.getByRole('button', { name: 'Read the report' }).click();
    await expect(samPage.getByText('Reading the report…')).toBeVisible();
    await read(target, 'day', dayReading);
    const report = samPage.getByRole('region', { name: 'Day report', exact: true }), numbers = samPage.getByRole('region', { name: 'Day report numbers' });
    await expect(numbers.getByText('$15,718.82')).toBeVisible({ timeout: 15_000 });
    await expect(numbers.getByRole('heading', { name: 'Check these numbers' })).toBeVisible();
    await expect(numbers.getByText('Adds up: fuel + non-fuel + taxes = total sales.')).toBeVisible();
    await expect(numbers.getByText('Gas by grade (Tank Report)')).toBeVisible();
    await expect(numbers.getByText('UNLD-1 → Regular')).toBeVisible();
    await expect(report.getByText('✓ Read · PERIOD FROM 11/15 11:58 PM TO 11/16 11:52 PM')).toBeVisible();
    await samPage.screenshot({ path: info.outputPath('employee-day-report.png'), fullPage: true });
    await samPage.getByRole('button', { name: 'Looks right · Save' }).click();
    await expect(report.getByText('Saved', { exact: true })).toBeVisible();
    await expect(report.getByText(/^Saved by Sam employee · /u)).toBeVisible();
    await expect(samPage.getByRole('region', { name: 'Day report numbers' }).getByRole('heading', { name: 'Numbers', exact: true })).toBeVisible();
    await expect(samPage.getByText('Saved numbers can only be changed by a manager or the owner.')).toBeVisible();
    await expect(samPage.getByRole('button', { name: 'Looks right · Save' })).toHaveCount(0);

    // Fuel: the empty "Gallons sold" boxes are filled from the checked day report, rounded to whole gallons; a box
    // that differs shows what the report says.
    const ownerHeaders = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' }, ledger = `/api/v1/locations/${location}/fuel-ledger`;
    const fuelToday = (await (await owner.request.get(`${ledger}?through=2026-01-01`, { headers: ownerHeaders })).json() as { today: string }).today;
    expect((await owner.request.post(`${ledger}/start`, { headers: { ...mutationHeaders(), ...ownerHeaders },
      data: { starts: [{ product: 'regular', start_date: fuelToday, opening: 9000 }, { product: 'premium', start_date: fuelToday, opening: 3000 }] } })).status()).toBe(200);
    await owner.goto(`/operations?location=${location}&module=fuel`);
    const sold = owner.getByRole('group', { name: 'Gallons sold' });
    await expect(sold.getByLabel('Regular', { exact: true })).toHaveValue('3,375');
    await expect(sold.getByLabel('Premium', { exact: true })).toHaveValue('549');
    await expect(sold.getByText('Gallons sold were filled in from today’s day report. Check them, add the closing tank readings, and save.')).toBeVisible();
    await expect(sold.getByText('From the day report: 3,375.268 gal')).toBeVisible();
    await expect(sold.getByText('Whole gallons only: .5 or more rounds up, under .5 rounds down.')).toBeVisible();
    await sold.getByLabel('Regular', { exact: true }).fill('3,300');
    await sold.getByRole('button', { name: /Regular: differs from the day report/u }).click();
    await expect(sold.getByText('Entered by hand: 3,300 gal. The day report says 3,375 gal (3375.268).')).toBeVisible();
    await sold.getByRole('button', { name: 'Use 3,375' }).click();
    await expect(sold.getByLabel('Regular', { exact: true })).toHaveValue('3,375');
    await sold.getByLabel('Regular', { exact: true }).fill('3,300');
    await sold.getByRole('button', { name: /Regular: differs from the day report/u }).click();
    await owner.setViewportSize(phone.viewport);
    await sold.screenshot({ path: info.outputPath('fuel-from-day-report.png') });
    await owner.setViewportSize({ width: 1280, height: 900 });

    // A cashier sees only the shift tills; register 1 is read and flagged, register 2 was not used.
    await moatazPage.goto(`/pos?location=${location}`);
    await expect(moatazPage.getByRole('heading', { name: 'Tills · Day shift' })).toBeVisible();
    await expect(moatazPage.getByRole('button', { name: 'Day report' })).toHaveCount(0);
    const reg1 = moatazPage.getByRole('region', { name: 'Tills · Day shift' });
    await reg1.getByLabel('Register 1 till report: choose photos').setInputFiles([{ name: 'till.jpg', mimeType: 'image/jpeg', buffer: await photo(moatazPage, 'Till Report') }]);
    await expect(reg1.getByRole('status').filter({ hasText: '✓ Ready' })).toHaveCount(1, { timeout: 60_000 });
    await reg1.getByRole('button', { name: 'Read the report' }).first().click();
    await read(target, 'till', tillReading);
    const till = moatazPage.getByRole('region', { name: 'Register 1 · POS #1 · required' });
    await expect(till.getByText('Short $24.52')).toBeVisible({ timeout: 15_000 });
    await expect(till.getByText('Adds up: sales + tax = total sales, and fuel + merchandise = total sales.')).toBeVisible();
    await till.getByRole('button', { name: 'Something’s wrong' }).click();
    await till.getByLabel('What looks wrong? (optional)').fill('Short looks too big');
    await till.getByRole('button', { name: 'Send to the manager' }).click();
    await expect(till.getByText(/^Flagged by Moataz employee · .* · “Short looks too big”\. The manager and owner were told\.$/u)).toBeVisible();
    await expect(till.getByText('Waiting for a fix')).toBeVisible();
    await reg1.getByRole('button', { name: 'Not used today (records $0)' }).click();
    const mine = moatazPage.getByRole('region', { name: 'My tills' });
    await expect(mine.getByText('Not used', { exact: true })).toBeVisible();
    await expect(mine.getByText('Short $24.52')).toBeVisible();
    await moatazPage.screenshot({ path: info.outputPath('employee-tills.png'), fullPage: true });

    // The manager is told, sees every till with the "Who sees this" note, and fixes the numbers.
    await monaPage.goto('/notifications');
    await expect(monaPage.getByText('A POS report needs checking').first()).toBeVisible();
    await expect(monaPage.getByText('A till is short or over').first()).toBeVisible();
    await monaPage.goto(`/pos?location=${location}&tab=tills`);
    await expect(monaPage.getByText('Who sees this:')).toBeVisible();
    const flagged = monaPage.getByRole('region', { name: 'Register 1 · POS #1 · required' });
    await expect(flagged.getByText(/^Needs checking · flagged by Moataz employee at .* · “Short looks too big”$/u)).toBeVisible();
    await flagged.getByRole('button', { name: 'Fix the numbers' }).click();
    await flagged.getByLabel('Amount').fill('4.52');
    await flagged.getByLabel('Note (optional)').fill('Counted the drawer again');
    await flagged.getByRole('button', { name: 'Save the fix' }).click();
    await expect(flagged.getByText('Short $4.52', { exact: true })).toBeVisible();
    await expect(flagged.getByText('Short / over: read Short $24.52 · fixed to Short $4.52')).toBeVisible();
    await expect(flagged.getByText(/Both values are kept · fixed by Mona manager, .* · “Counted the drawer again”/u)).toBeVisible();
    await monaPage.screenshot({ path: info.outputPath('manager-tills.png'), fullPage: true });
    await monaPage.goto(`/pos?location=${location}`);
    await expect(monaPage.getByRole('region', { name: 'Day report numbers' }).getByText('$15,718.82')).toBeVisible();

    // Dashboard: total sales in dollars with the scale on the left; tapping a day shows each station's number.
    await monaPage.goto(`/?location=${location}`);
    const sales = monaPage.getByRole('region', { name: 'Sales', exact: true });
    await expect(sales.getByRole('img', { name: /Total sales per day/u })).toBeVisible();
    await expect(sales.getByText(/\$15,718\.82/u).first()).toBeVisible();
    await sales.getByRole('button', { name: 'Inside sales' }).click();
    await expect(sales.getByText(/\$1,960\.10/u).first()).toBeVisible();
    await monaPage.screenshot({ path: info.outputPath('manager-dashboard.png'), fullPage: true });

    // Reports: POS sales and tills for a period, with downloads.
    await monaPage.goto(`/reports?location=${location}`);
    await monaPage.getByRole('group', { name: 'Report' }).getByRole('button', { name: 'POS sales' }).click();
    const posReport = monaPage.locator('.pos-report');
    await expect(posReport.getByLabel('Locations')).toHaveValue('POS [full managers] location A');
    await posReport.getByRole('button', { name: 'Generate report' }).click();
    const salesReport = posReport.getByRole('region', { name: 'POS sales report' });
    await expect(salesReport).toContainText('$15,718.82');
    await expect(salesReport).toContainText('Regular');
    await monaPage.getByRole('group', { name: 'Report' }).getByRole('button', { name: 'Tills · short / over' }).click();
    await posReport.getByRole('button', { name: 'Generate report' }).click();
    const tillReport = posReport.getByRole('region', { name: 'Tills short and over report' });
    await expect(tillReport).toContainText('Moataz');
    await expect(tillReport).toContainText('Short $4.52');
    const download = monaPage.waitForEvent('download');
    await posReport.getByRole('link', { name: 'Download Excel' }).click();
    expect((await download).suggestedFilename()).toMatch(/^pos-tills-.*\.xlsx$/u);
    await monaPage.screenshot({ path: info.outputPath('manager-reports.png'), fullPage: true });

    // The fuel names read are listed in setup.
    await owner.goto(`/administration?location=${location}`);
    await expect(setup.getByLabel('PREM fuel', { exact: true })).toHaveValue('premium');
    await setup.getByLabel('PREM fuel', { exact: true }).selectOption('diesel');
    await setup.getByRole('button', { name: 'Save fuel names' }).click();
    await expect(setup.getByText('Saved. Reports read from now on use these fuels.')).toBeVisible();
    await owner.setViewportSize(phone.viewport);
    await setup.screenshot({ path: info.outputPath('pos-setup.png') });
  } finally {
    await closeFixture(contexts, pool);
  }
});

test('POS cases from the canvas: till off for managers (J), nothing to send (G), not on a shift (F)', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'POS off [full managers]'), location = target.locations[0];
  const worker1 = await createTenantActor(pool, target, 'employee', [location], 'Nora');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: worker1.membershipId ?? '', kind: 'employee',
    includeCancel: false, expectedAssignmentVersion: 1, idempotencyKey: crypto.randomUUID() });
  const manager = await createTenantActor(pool, target, 'manager', [location], 'Mike');
  const next = half(Date.now() + 26 * 3_600_000);
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Tomorrow', idempotencyKey: crypto.randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: crypto.randomUUID(),
    assignments: [{ employeeLocationId: worker1.employeeLocationIds[0] ?? '', localDate: new Date(next).toISOString().slice(0, 10),
      localStartAt: new Date(next).toISOString().slice(0, 19), localEndAt: new Date(next + 4 * 3_600_000).toISOString().slice(0, 19),
      resolvedStartAt: new Date(next).toISOString(), resolvedEndAt: new Date(next + 4 * 3_600_000).toISOString(), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0,
      responsibilities: [], overlapApproved: false }] });
  const contexts: BrowserContext[] = [];
  const openPage = async (actor: HttpActor) => {
    const context = await actorContext(browser, actor);
    contexts.push(context);
    return context.newPage();
  };
  try {
    const mike = await openPage(manager), nora = await openPage(worker1);
    for (const page of [mike, nora]) await page.setViewportSize({ width: 390, height: 844 });
    // J: the till is off, but managers and owners still see Shift tills and are told how to turn it on.
    await mike.goto(`/pos?location=${location}`);
    await mike.getByRole('navigation', { name: 'POS reports' }).getByRole('button', { name: 'Shift tills' }).click();
    const off = mike.getByRole('region', { name: 'POS till is off' });
    await expect(off.getByRole('heading', { name: 'POS till is off at POS off [full managers] location A' })).toBeVisible();
    await expect(off.getByRole('link', { name: 'Turn on in Operational setup' })).toHaveAttribute('href', `/administration?location=${location}`);
    // G: an employee who is not sending the day report at a store with the till off.
    await nora.goto(`/pos?location=${location}`);
    await expect(nora.getByText('Nothing for you to send today.')).toBeVisible();
    await expect(nora.getByText('POS till is off at this store.', { exact: false })).toBeVisible();
    // F: the till is on, and the employee is not on a shift: when the next one starts.
    await savePosSetup(pool, { sessionId: target.owner.sessionId, locationId: location, command: { expected_version: 0, till_on: true, alert_minor_units: null, registers: [] } });
    await nora.reload();
    await expect(nora.getByRole('navigation', { name: 'POS reports' })).toHaveCount(0);
    await expect(nora.getByText('You’re not on a shift now. Tills are sent during your shift, or within your grace time after clock-out.')).toBeVisible();
    await expect(nora.getByText(/^Next shift: /u)).toBeVisible();
  } finally {
    await closeFixture(contexts, pool);
  }
});
