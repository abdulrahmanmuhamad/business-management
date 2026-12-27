import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion, changeLocationAssignment, createPayout, createSafeDrop, executeFoundationCounterCommand, withTenantTransaction } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, inspectionPool, mutationHeaders, runtimePool, type HttpActor, type HttpTenant, grantTemporaryCoverage } from './bm013-http-helpers';
import { clockedWhole } from '../support/own-clock';
import { choose, openEntry, openPayout, openSafeDrop } from './transactions-helpers';
import { monday, moveDate } from '../../apps/web/lib/employee-presentation';

const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const form = (page: Page, name: string) => page.locator('form').filter({ has: page.getByRole('heading', { name, exact: true }) });
async function published(pool: ReturnType<typeof runtimePool>, target: HttpTenant, actor: HttpActor) {
  for (const [index, locationId] of target.locations.slice(0, 2).entries()) {
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Synthetic FE02 published shifts', idempotencyKey: randomUUID() });
    const now = Math.floor(Date.now() / 1000) * 1000, date = new Date(now).toISOString().slice(0, 10), tomorrow = moveDate(date, 1);
    // Both locations must have shifts in the week this walkthrough opens.
    // On Sunday, use Friday's overnight shift instead of next week's Monday.
    const overnightDate = monday(tomorrow) === monday(date) ? tomorrow : moveDate(date, -2), following = moveDate(overnightDate, 1);
    const start = index === 0 ? new Date(now - 3600_000).toISOString() : `${overnightDate}T22:00:00.000Z`;
    const end = index === 0 ? new Date(now + 3600_000).toISOString() : `${following}T02:00:00.000Z`;
    await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments: [{ employeeLocationId: actor.employeeLocationIds[index] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19), resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }], idempotencyKey: randomUUID() });
  }
}
async function otp(page: Page, email: string) {
  await page.goto('/sign-in'); await page.getByLabel('Email address').fill(email); await page.getByRole('button', { name: 'Send one-time code' }).click();
  await expect(page.getByText('A one-time code was sent')).toBeVisible();
  const capture = await page.request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` } });
  expect(capture.status()).toBe(200); const code = await capture.json() as { otp: string };
  await page.getByLabel('One-time code').fill(code.otp); await page.getByRole('button', { name: 'Verify and sign in' }).click();
  await expect(page).not.toHaveURL(/\/sign-in/u);
}

for (const width of [390, 768, 1280, 1440]) test(`FE02 genuine employee OTP, all pages at ${width}px, calendar and retained personal paths`, async ({ browser }, info) => {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'fe02-walkthrough'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-walkthrough-worker');
  await grantOperations(pool, target, employee, loc, ['view', 'create', 'edit', 'cancel']); await published(pool, target, employee);
  await createSafeDrop(pool, { sessionId: employee.sessionId, locationId: loc, occurredAt: new Date().toISOString(), category: 'Reg Safe', pncMachineId: null, amount: { currency: 'USD', minorUnits: '12345' }, idempotencyKey: randomUUID() });
  const email = (await inspect.query<{ email: string }>('SELECT email FROM bm_auth.users WHERE id=$1', [employee.userId])).rows[0]?.email;
  if (!email) throw Error('Missing synthetic OTP identity');
  const context = await browser.newContext({ timezoneId: 'America/Los_Angeles' }), page = await context.newPage();
  try {
    await otp(page, email);
    const routes = [ ['', /My day/u], ['schedule', 'My schedule'], ['operations', 'Transactions'], ['my-entries', 'My Entries'], ['workforce', 'My hours'], ['pay', 'My pay'], ['pos', 'POS reports'], ['notifications', 'Notifications'], ['account/security', 'My account'] ] as const;
    {
      await page.setViewportSize({ width, height: 900 });
      for (const [route, heading] of routes) {
        await page.goto(`/${route}${route === 'account/security' ? '' : `?location=${loc}`}`);
        await expect(page.getByRole('heading', { name: heading, exact: typeof heading === 'string' })).toBeVisible();
        if (!route) {
          await expect(page.getByText(/Today’s published shift/u)).toBeVisible();
          await expect(page.getByText('Loading your shifts…', { exact: true })).toHaveCount(0);
          await expect(page.locator('.employee-today').getByText(/fe02-walkthrough location A/u)).toBeVisible();
          await expect(page.getByRole('link').filter({ hasText: 'USD 123.45' })).toBeVisible();
        }
        if (route === 'schedule') {
          await expect(page.getByText('Loading published schedule…')).toHaveCount(0);
          const presentation = page.locator(width < 768 ? '.employee-calendar-agenda' : '.employee-calendar-scroll');
          await expect(presentation.getByText('fe02-walkthrough location A', { exact: true }).first()).toBeVisible();
          await expect(presentation.getByText('fe02-walkthrough location B', { exact: true }).first()).toBeVisible();
          await page.getByRole('button', { name: 'Next week', exact: true }).click();
          await page.getByRole('button', { name: 'Previous week', exact: true }).click();
          await page.getByRole('button', { name: 'Today', exact: true }).click();
          // Phase 4: unfinished leave and coverage requests are not shown at all
          await expect(page.getByText(/Coming soon/u)).toHaveCount(0);
          await expect(page.getByRole('button', { name: 'Request time off', exact: true })).toHaveCount(0);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`${route.replaceAll('/', '-') || 'home'}-${width}.png`), fullPage: true });
      }
      for (const module of ['fuel', 'ebt', 'lottery', 'pnc', 'pos']) {
        await page.goto(`/operations?location=${loc}&module=${module}`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`operations-${module}-${width}.png`), fullPage: true });
      }
    }
    await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/schedule?location=${loc}`); await page.getByRole('button', { name: 'Week', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Scrollable weekly calendar' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByRole('button', { name: 'Agenda', exact: true }).click();
    const summary = page.locator('.employee-calendar-agenda summary').first(); await summary.focus(); await page.keyboard.press('Enter'); await expect(page.locator('.employee-calendar-agenda details').first()).toHaveAttribute('open', '');
    await page.screenshot({ path: info.outputPath('mobile-agenda-keyboard-detail.png'), fullPage: true });
    await changeLocationAssignment(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, assignmentId: employee.employeeLocationIds[0] ?? '', role: 'employee', status: 'inactive', activeFrom: '2020-01-01', expectedVersion: 1, idempotencyKey: randomUUID() });
    await changeLocationAssignment(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, assignmentId: employee.employeeLocationIds[1] ?? '', role: 'employee', status: 'inactive', activeFrom: '2020-01-01', expectedVersion: 1, idempotencyKey: randomUUID() });
    for (const [route, heading] of [['schedule', 'My schedule'], ['workforce', 'My hours'], ['pay', 'My pay'], ['my-entries', 'My Entries']] as const) {
      await page.goto(`/${route}`); await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    }
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

for (const role of ['employee', 'manager', 'owner'] as const) test(`FE02 ${role} conditional payout switching persists exact payloads and keeps failed drafts`, async ({ browser }, info) => {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, `fe02-${role}-forms`), loc = target.locations[0];
  const actor = role === 'owner' ? target.owner : await createTenantActor(pool, target, role, target.locations.slice(0, 2), `fe02-${role}-worker`);
  if (role !== 'owner') await grantOperations(pool, target, actor, loc, ['view', 'create', 'edit', 'cancel']);
  if (role === 'employee') await published(pool, target, actor);
  const context = await actorContext(browser, actor), page = await context.newPage(), owner = await actorContext(browser, target.owner);
  // Employees cannot confirm amounts above the $2,000 location cap, so they exercise exact money below it.
  const exactAmount = role === 'employee' ? '1234.56' : '90071992547409.93', exactMinor = role === 'employee' ? '123456' : '9007199254740993';
  // Amounts above the location cap ask the owner or manager to confirm in a dialog.
  const confirmLarge = async () => { if (role !== 'employee') await page.getByRole('dialog').getByRole('button', { name: 'Yes, save it', exact: true }).click(); };
  try {
    const vendorResponse = await owner.request.post(`/api/v1/locations/${loc}/vendors`, { headers: { ...headers, ...mutationHeaders() }, data: { name: 'Synthetic existing vendor', location_ids: [loc] } });
    expect(vendorResponse.status()).toBe(201); const vendor = await vendorResponse.json() as { id: string };
    await page.goto(`/operations?location=${loc}`);
    const payout = await openPayout(page), vendors_ = payout.locator('select[name=vendor_id]'); await expect(vendors_.locator('option')).toHaveCount(3); await vendors_.selectOption('other');
    await expect(payout.getByLabel('Check number', { exact: true })).toHaveCount(0);
    await choose(payout, 'Check'); await payout.getByLabel('Check number', { exact: true }).fill('UNUSED');
    await choose(payout, 'Cash'); await expect(payout.getByLabel('Check number')).toHaveCount(0);
    await choose(payout, 'Check'); await expect(payout.getByLabel('Check number')).toHaveValue('');
    await choose(payout, 'Cash');
    await payout.getByLabel('Vendor name', { exact: true }).fill('Unused custom vendor'); await vendors_.selectOption(vendor.id); await expect(payout.getByLabel('Vendor name', { exact: true })).toHaveCount(0);
    await vendors_.selectOption('other'); await expect(payout.getByLabel('Vendor name', { exact: true })).toHaveValue('');
    await vendors_.selectOption(vendor.id); await payout.getByLabel('Invoice number').fill('INV-FE02'); await payout.getByLabel('Amount', { exact: true }).fill(exactAmount);
    const path = `/api/v1/locations/${loc}/payouts`;
    const failed = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST');
    await page.route(url => url.pathname === path, async route => { if (route.request().method() === 'POST') await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ message: 'Synthetic transient failure' }) }); else await route.continue(); });
    await payout.getByRole('button', { name: 'Save payout' }).click(); await confirmLarge(); const failedResponse = await failed; expect(failedResponse.status()).toBe(503); await expect(page.getByRole('alert').filter({ hasText: 'Synthetic transient failure' })).toBeVisible();
    await expect(payout.getByLabel('Amount', { exact: true })).toHaveValue(exactAmount); await expect(vendors_).toHaveValue(vendor.id);
    await page.unrouteAll({ behavior: 'wait' });
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST');
    await payout.getByRole('button', { name: 'Save payout' }).click(); await confirmLarge(); const response = await saved; expect(response.status()).toBe(201);
    expect(response.request().headers()['idempotency-key']).toBe(failedResponse.request().headers()['idempotency-key']);
    expect(response.request().postDataJSON()).toMatchObject({ method: 'Cash', purpose: 'Vendor', vendor_id: vendor.id, invoice_number: 'INV-FE02', amount: { currency: 'USD', minor_units: exactMinor } });
    expect(response.request().postDataJSON()).not.toHaveProperty('check_number'); expect(response.request().postDataJSON()).not.toHaveProperty('other_name');
    const record = await response.json() as { id: string }; const readback = await context.request.get(`${path}/${record.id}`, { headers }); expect(readback.status()).toBe(200); expect(await readback.json()).toMatchObject({ vendor_id: vendor.id, amount: { currency: 'USD', minor_units: exactMinor } });
    await openPayout(page); await choose(payout, 'Owner expense'); await expect(vendors_).toHaveCount(0); await expect(payout.getByLabel('Invoice number')).toHaveCount(0);
    await payout.getByLabel('Amount', { exact: true }).fill('0'); await payout.getByRole('button', { name: 'Save payout' }).click(); await expect(page.getByRole('alert').filter({ hasText: 'Enter a valid amount' })).toBeVisible();
    await choose(payout, 'Vendor'); await vendors_.selectOption('other'); await payout.getByLabel('Vendor name', { exact: true }).fill('Synthetic single payout vendor'); await payout.getByLabel('Invoice number').fill('INV-OTHER'); await payout.getByLabel('Amount', { exact: true }).fill('1.23'); await choose(payout, 'Check'); await payout.getByLabel('Check number').fill('00017');
    let submissions = 0; const countSubmissions = (request: { method(): string; url(): string }) => { if (request.method() === 'POST' && new URL(request.url()).pathname === path) submissions++; }; page.on('request', countSubmissions);
    const otherSave = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST'); await payout.getByRole('button', { name: 'Save payout' }).dblclick(); const other = await otherSave; expect(other.status()).toBe(201); expect(submissions).toBe(1); page.off('request', countSubmissions);
    expect(other.request().postDataJSON()).toMatchObject({ method: 'Check', check_number: '00017', other_name: 'Synthetic single payout vendor', invoice_number: 'INV-OTHER' }); expect(other.request().postDataJSON()).not.toHaveProperty('vendor_id');
    const vendors = await context.request.get(`/api/v1/locations/${loc}/vendors`, { headers }); expect((await vendors.json()).items).toHaveLength(1);
    if (role === 'employee') {
      await page.setViewportSize({ width: 390, height: 844 }); await openPayout(page); await payout.getByLabel('Amount', { exact: true }).focus();
      expect(await payout.getByLabel('Amount', { exact: true }).getAttribute('inputmode')).toBe('decimal');
      expect(await payout.getByLabel('Amount', { exact: true }).evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
      await page.setViewportSize({ width: 390, height: 460 }); const save = payout.getByRole('button', { name: 'Save payout' }); await save.scrollIntoViewIfNeeded(); await expect(save).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath('employee-short-viewport-form.png'), fullPage: true });
    }
    await page.screenshot({ path: info.outputPath(`${role}-conditional-form-readback.png`), fullPage: true });
  } finally { await context.close(); await owner.close(); await pool.end(); await inspect.end(); }
});

test('FE02 own Hours and private advance request complete through employee personal commands', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'fe02-own-work-pay'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-own-work-pay-worker'); await published(pool, target, employee); await published(pool, target, employee);
  const context = await actorContext(browser, employee, 'UTC'), page = await context.newPage();
  try {
    await page.goto(`/workforce?location=${loc}`); await page.getByRole('button', { name: 'I forgot to clock in or out' }).click(); const time = form(page, 'Enter your time');
    await expect(form(page, 'Manager Time Entry')).toHaveCount(0); await expect(form(page, 'Effective Hourly Rate')).toHaveCount(0);
    await expect(time.getByLabel('Work location').locator('option')).toHaveCount(2);
    const assignments = await (await context.request.get('/api/v1/me/schedule', { headers })).json() as { items: { id: string; location_id: string; state: string; starts_at: string }[] };
    expect(assignments.items.some(item => item.state !== 'published')).toBe(true);
    await expect(time.getByLabel('Work location')).toHaveValue(employee.employeeLocationIds[0] ?? '');
    await time.getByLabel('Why?', { exact: true }).fill('Location switch keeps this synthetic draft');
    for (const index of [1, 0]) {
      await time.getByLabel('Work location').selectOption(employee.employeeLocationIds[index] ?? '');
      // Owner, 15 Dec 2026: only shifts that have started are listed (time cannot be entered for a shift still to come).
      const expected = assignments.items.filter(item => item.location_id === target.locations[index] && item.state === 'published' && Date.parse(item.starts_at) <= Date.now()).map(item => item.id).sort();
      await expect.poll(() => time.getByLabel('Shift').locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value).filter(Boolean).sort())).toEqual(expected);
      await expect(time.getByLabel('Why?', { exact: true })).toHaveValue('Location switch keeps this synthetic draft');
    }
    const shift = assignments.items.find(item => item.location_id === loc && item.state === 'published'); if (!shift) throw Error('Missing own published shift');
    await time.getByLabel('Work location').selectOption(employee.employeeLocationIds[0] ?? '');
    // Today's shift is chosen without picking it, and Start is filled from it.
    await expect(time.getByLabel('Shift')).toHaveValue(shift.id); await expect(time.getByLabel('Start', { exact: true })).not.toHaveValue('');
    await time.getByLabel('Shift').selectOption(shift.id);
    const now = Math.floor(Date.now() / 60_000) * 60_000, start = new Date(now - 30 * 60_000).toISOString().slice(0, 16), end = new Date(now).toISOString().slice(0, 16);
    await time.getByLabel('Start', { exact: true }).fill(start); await time.getByLabel('End', { exact: true }).fill(end);
    await time.getByLabel('Break start (optional)').fill(new Date(now - 25 * 60_000).toISOString().slice(0, 16)); await time.getByLabel('Break end (optional)').fill(new Date(now - 20 * 60_000).toISOString().slice(0, 16));
    const timeSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/me/unscheduled-work' && response.request().method() === 'POST'); await time.getByRole('button', { name: 'Send for approval' }).click(); expect((await timeSaved).status()).toBe(201);
    // Owner, 23 Dec 2026: a forgotten shift is a request. The rest of this test works on a record from the clock.
    await expect(page.getByRole('status').filter({ hasText: 'It is counted once a manager or the owner approves it.' })).toBeVisible();
    await expect(page.getByRole('button').filter({ hasText: 'Time log' })).toHaveCount(0);
    const inspect = inspectionPool(); try { await clockedWhole(inspect, shift.id); } finally { await inspect.end(); }
    const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    expect((await context.request.post('/api/v1/me/time-logs', { headers: mutationHeaders(), data: { employee_location_id: employee.employeeLocationIds[0], shift_assignment_id: shift.id, starts_at: at(30), ends_at: at(0),
      breaks: [{ starts_at: at(25), ends_at: at(20) }], notes: '' } })).status()).toBe(201);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(page.getByRole('button').filter({ hasText: 'Time log' }).first()).toBeVisible(); await page.getByRole('button', { name: 'Show exact times (to the second)' }).click(); await page.getByRole('button', { name: 'Refresh comparison', exact: true }).click();
    const totals = page.getByLabel('Complete filtered weekly totals', { exact: true }); await expect(totals.getByText('30m', { exact: true })).toBeVisible(); await expect(totals.getByText('5m', { exact: true })).toBeVisible(); await expect(totals.getByText('25m', { exact: true })).toBeVisible();
    await page.getByRole('button').filter({ hasText: 'Time log' }).first().click(); const timeProposal = form(page, 'Correct Record'); await timeProposal.getByRole('textbox', { name: 'Notes', exact: true }).fill('Retained synthetic hours proposal');
    await page.route(url => url.pathname === '/api/v1/me/time-logs', intercepted => intercepted.fulfill({ status: 503, json: { message: 'Synthetic hours transport failure' } }), { times: 1 });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click(); await expect(page.locator('p[role=alert]').filter({ hasText: 'Synthetic hours transport failure' })).toBeVisible(); await expect(timeProposal.getByRole('textbox', { name: 'Notes', exact: true })).toHaveValue('Retained synthetic hours proposal'); await page.unrouteAll({ behavior: 'wait' });
    await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({ path: info.outputPath('own-hours-recorded.png'), fullPage: true });
    await page.goto(`/pay?location=${loc}`); const advance = form(page, 'Request an advance'); await expect(advance.getByLabel('Work location').locator('option')).toHaveCount(2); await advance.getByLabel('Amount').fill('25.01');
    const advanceSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/me/advances' && response.request().method() === 'POST'); await advance.getByRole('button', { name: 'Send request', exact: true }).click(); expect((await advanceSaved).status()).toBe(201);
    await expect(page.getByRole('button').filter({ hasText: 'USD 25.01' })).toBeVisible(); await page.getByRole('button').filter({ hasText: 'USD 25.01' }).click(); await expect(page.getByRole('heading', { name: 'Repayment History', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Authorized Advance Queue', exact: true })).toHaveCount(0); await page.screenshot({ path: info.outputPath('own-advance-detail.png'), fullPage: true });
  } finally { await context.close(); await pool.end(); }
});

test('FE02 private payout projection is locked and protected amounts never reach employee view', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'fe02-private'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [loc], 'fe02-private-worker');
  const subject = employee.employeeLocationIds[0]; if (!subject) throw Error('Missing synthetic pay subject');
  const payroll = await createPayout(pool, { sessionId: target.owner.sessionId, locationId: loc, occurredAt: new Date().toISOString(), method: 'Cash', purpose: 'Payroll', paySubjectId: subject, amount: { currency: 'USD', minorUnits: '987654321' }, idempotencyKey: randomUUID() });
  const context = await actorContext(browser, employee);
  try {
    const response = await context.request.get(`/api/v1/locations/${loc}/payouts?business_date=${new Date().toISOString().slice(0, 10)}`, { headers }); expect(response.status()).toBe(200); expect(await response.text()).not.toContain('987654321');
    const page = await context.newPage(); await page.goto(`/operations?location=${loc}`); await page.getByRole('button', { name: 'Everyone today', exact: true }).click(); await expect(page.getByText('Employee payment · Private')).toBeVisible();
    expect(await page.content()).not.toContain('987654321');
    await page.getByText('Employee payment · Private').click();
    await expect(page.getByText('Only people who may see pay can see who was paid, how much and the note.')).toBeVisible(); await expect(page.getByRole('button', { name: 'Change details', exact: true })).toHaveCount(0);
    const read = await context.request.get(`/api/v1/locations/${loc}/payouts/${payroll.id}`, { headers }); expect(read.status()).toBe(200); expect(await read.text()).not.toContain('987654321');
  } finally { await context.close(); await pool.end(); }
});

test('FE02 personal schedule retains transient context and fences delayed success after confirmed denial', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'fe02-schedule-recovery');
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-schedule-recovery-worker');
  await published(pool, target, employee);
  const context = await actorContext(browser, employee), page = await context.newPage();
  const path = '/api/v1/me/schedule';
  let release = () => {}, started = () => {}, finished = () => {};
  const held = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { started = resolve; }), completed = new Promise<void>(resolve => { finished = resolve; });
  try {
    await page.goto('/schedule'); const calendar = page.getByRole('region', { name: 'Scrollable weekly calendar' });
    await expect(calendar.getByText('fe02-schedule-recovery location A', { exact: true }).first()).toBeVisible();
    let phase = 0;
    await page.route(url => url.pathname === path, async route => {
      if (phase === 0) { phase++; await route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }); return; }
      if (phase === 1) { phase++; const response = await route.fetch(); expect(response.status()).toBe(200); started(); await held; await route.fulfill({ response }); finished(); return; }
      await route.continue();
    });
    await page.getByRole('button', { name: 'Refresh schedule', exact: true }).click(); await expect(page.locator('p[role=alert]').filter({ hasText: 'Schedule temporarily' })).toBeVisible();
    await expect(calendar.getByText('fe02-schedule-recovery location A', { exact: true }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Refresh schedule', exact: true }).click(); await entered;
    // A focus refresh is a new authority check, even while an old transport is held.
    await inspect.query('DELETE FROM bm_auth.sessions WHERE id=$1', [employee.sessionId]);
    await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await expect(page.locator('p[role=alert]').filter({ hasText: 'Schedule access denied' })).toBeVisible();
    await expect(calendar.getByText('fe02-schedule-recovery location A', { exact: true })).toHaveCount(0);
    release(); await completed; await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    await expect(calendar.getByText('fe02-schedule-recovery location A', { exact: true })).toHaveCount(0);
  } finally { release(); await context.close(); await pool.end(); await inspect.end(); }
});

test('FE02 all Safe Drop destinations, own correction history and separately denied cancellation', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'fe02-cash'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-cash-worker');
  await published(pool, target, employee); await grantOperations(pool, target, employee, loc, ['view', 'create', 'edit']);
  await withTenantTransaction(pool, target.tenantId, client => client.query("INSERT INTO bm.pnc_machines(tenant_id,id,location_id,label,active_from) VALUES($1,$2,$3,'Synthetic FE02 single safe','2020-01-01')", [target.tenantId, randomUUID(), loc]));
  const context = await actorContext(browser, employee), page = await context.newPage();
  try {
    await page.goto(`/operations?location=${loc}`); const cash = await openSafeDrop(page);
    await expect(cash.locator('[name=pnc_machine_id]')).toHaveCount(0);
    let id = '';
    for (const [destination, name] of [['Reg Safe', 'Weekend Safe Drop'], ['Liquid Cash', "1's and 5's"], ['PNC Safe', 'PNC Safe']] as const) {
      await openSafeDrop(page); await choose(cash, name); await cash.getByLabel('Amount').fill('12.34');
      const saving = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/v1/locations/${loc}/safe-drops`);
      await cash.getByRole('button', { name: 'Save safe drop' }).click(); const response = await saving; expect(response.status()).toBe(201);
      const saved = await response.json() as { id: string }; if (!id) id = saved.id;
      expect(response.request().postDataJSON()).toMatchObject({ category: destination, pnc_machine_id: null, amount: { currency: 'USD', minor_units: '1234' } });
    }
    const table = page.getByRole('table', { name: /Safe drops and payouts on/u }); await expect(table.getByRole('button')).toHaveCount(3);
    const opened = await openEntry(page, 'Weekend Safe Drop'); await expect(opened.getByRole('button', { name: 'Cancel entry', exact: true })).toHaveCount(0);
    await opened.getByRole('button', { name: 'Change details', exact: true }).click(); const correct = page.getByRole('dialog', { name: 'Change entry', exact: true });
    await correct.getByLabel('Amount').fill('99.99');
    await page.route(url => url.pathname === `/api/v1/locations/${loc}/transactions-day`, intercepted => intercepted.fulfill({ status: 503, json: { message: 'Synthetic cash transport failure' } }));
    await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await expect(page.getByText(/didn’t load$/u).first()).toBeVisible(); await expect(page.getByText('What you see is from the last time it loaded.')).toBeVisible(); await expect(correct.getByLabel('Amount')).toHaveValue('99.99'); await page.unrouteAll({ behavior: 'wait' });
    const before = await (await context.request.get(`/api/v1/locations/${loc}/safe-drops/${id}`, { headers })).json();
    await correct.getByLabel('Amount').fill('13.45'); await correct.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByText('Changes saved.')).toBeVisible(); await expect(page.getByRole('region', { name: 'History' }).getByRole('listitem')).toHaveCount(2);
    const after = await (await context.request.get(`/api/v1/locations/${loc}/safe-drops/${id}`, { headers })).json(); expect(after.editable_until).toBe(before.editable_until); expect(after.created_at).toBe(before.created_at);
    await page.screenshot({ path: info.outputPath('safe-destinations-history.png'), fullPage: true });
    await page.goto('/my-entries'); await expect(page.getByRole('heading', { name: 'My Fuel contributions', exact: true })).toHaveCount(0); // older Fuel readings are hidden from the app (13 Nov 2026)
    await page.getByRole('button').filter({ hasText: 'USD 13.45' }).click(); await expect(page.getByRole('region', { name: 'Personal entry detail' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Revision history', exact: true })).toBeVisible(); await expect(page.getByText('Correction deadline', { exact: true })).toBeVisible();
  } finally { await context.close(); await pool.end(); }
});

test('FE02 own Fuel exact correction and retained read-only history after location loss', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'fe02-fuel-history'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-fuel-history-worker');
  await published(pool, target, employee); await grantOperations(pool, target, employee, loc, ['view', 'create', 'edit', 'cancel']);
  const context = await actorContext(browser, employee), owner = await actorContext(browser, target.owner);
  try {
    const config = await (await owner.request.get(`/api/v1/locations/${loc}/fuel/grades`, { headers })).json() as { items: { id: string; kind: string; label: string; grade_id: string }[] };
    const tank = config.items.find(item => item.kind === 'tank' && item.label === 'Regular tank'); if (!tank) throw Error('Missing synthetic configured Fuel tank');
    const assignments = await (await context.request.get('/api/v1/me/schedule', { headers })).json() as { items: { id: string; location_id: string; state: string }[] };
    const shift = assignments.items.find(item => item.location_id === loc && item.state === 'published'); if (!shift) throw Error('Missing synthetic published shift');
    const root = `/api/v1/locations/${loc}/fuel/contributions`, now = new Date().toISOString();
    const saved = await context.request.post(root, { headers: { ...headers, ...mutationHeaders() }, data: { business_date: now.slice(0, 10), grade_id: tank.grade_id, tank_id: tank.id, shift_assignment_id: shift.id, kind: 'delivery', gallons: '1.000001', occurred_at: now, expected_worksheet_version: 0, notes: 'PRIVATE synthetic Fuel note' } });
    expect(saved.status()).toBe(201); const item = await saved.json() as { id: string };
    // The older personal Fuel history is no longer shown in the app (13 Nov 2026); its API keeps the retained history.
    const page = await context.newPage(); await page.goto('/my-entries'); await expect(page.getByRole('heading', { name: 'My Fuel contributions', exact: true })).toHaveCount(0);
    const detailRead = await context.request.get(`/api/v1/me/fuel/contributions/${item.id}`, { headers }); expect(detailRead.status()).toBe(200);
    const detail = await detailRead.json() as { version: number; occurred_at: string; capabilities: { can_correct?: boolean } }; expect(detail.capabilities.can_correct).toBe(true);
    expect(JSON.stringify(detail)).not.toContain('PRIVATE synthetic Fuel note');
    const correction = await context.request.post(`${root}/${item.id}/corrections`, { headers: { ...headers, ...mutationHeaders() }, data: { expected_version: detail.version, reason: 'Synthetic exact correction', gallons: '2.000002', occurred_at: detail.occurred_at } });
    expect(correction.status()).toBe(200);
    const readback = await context.request.get(`/api/v1/me/fuel/contributions/${item.id}`, { headers }); expect(readback.status()).toBe(200); expect(await readback.json()).toMatchObject({ gallons: '2.000002', version: 2 });
    await changeLocationAssignment(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, assignmentId: employee.employeeLocationIds[0] ?? '', role: 'employee', status: 'inactive', activeFrom: '2020-01-01', expectedVersion: 1, idempotencyKey: randomUUID() });
    const retained = await context.request.get(`/api/v1/me/fuel/contributions/${item.id}`, { headers }); expect(retained.status()).toBe(200);
    const retainedBody = await retained.json() as { gallons: string; capabilities: { can_correct?: boolean; can_cancel?: boolean } };
    expect(retainedBody.gallons).toBe('2.000002'); expect(retainedBody.capabilities.can_correct).not.toBe(true); expect(retainedBody.capabilities.can_cancel).not.toBe(true);
    const revisions = await (await context.request.get(`/api/v1/me/fuel/contributions/${item.id}/revisions?limit=25`, { headers })).json() as { items: { version: number; gallons: string }[] };
    expect(revisions.items.map(revision => [revision.version, revision.gallons])).toEqual(expect.arrayContaining([[2, '2.000002']]));
    void info;
    // The existing generic Foundation consumer supports its internal counter event
    // only. Assert Fuel's real terminal boundary, retain its quarantine history,
    // then exercise canonical successful work to leave the shared fixture healthy.
    // This is queue-fixture recovery, not a claim of a completed Fuel integration.
    const queueInspector = inspectionPool();
    try {
      const fuelDeliveries = async () => (await queueInspector.query(
        `SELECT e.aggregate_version AS version,d.status,d.last_error AS error
           FROM bm.outbox_events e JOIN bm.outbox_deliveries d ON d.tenant_id=e.tenant_id AND d.event_id=e.id
          WHERE e.tenant_id=$1 AND e.aggregate_id=$2 AND e.aggregate_type='fuel' AND d.consumer='foundation-worker'
          ORDER BY e.aggregate_version`, [target.tenantId, item.id])).rows;
      await expect.poll(fuelDeliveries).toEqual([1, 2].map(version => ({ version, status: 'quarantined', error: 'Unsupported foundation event type or schema version.' })));
      const before = await context.request.get('http://127.0.0.1:3101/ready');
      const recovery = await executeFoundationCounterCommand(pool, { tenantId: target.tenantId, actorId: target.owner.userId, locationId: loc, counterId: randomUUID(), name: 'Synthetic FE02 queue recovery proof', delta: '1', expectedVersion: 0, idempotencyKey: randomUUID() });
      const recoveredDelivery = async () => (await queueInspector.query(
        `SELECT status,attempt_count,(SELECT count(*)::int FROM bm.consumer_effects WHERE tenant_id=$1 AND event_id=$2) AS effects
           FROM bm.outbox_deliveries WHERE tenant_id=$1 AND event_id=$2 AND consumer='foundation-worker'`, [target.tenantId, recovery.outboxEventId])).rows[0];
      await expect.poll(recoveredDelivery).toMatchObject({ status: 'processed', attempt_count: 1, effects: 1 });
      // Post-#252 audit CP16 (migration 229): readiness follows quarantined jobs until they are resolved. Fuel's events
      // stopped as unsupported by the generic consumer are routing, not failures, so they never make the worker unready.
      // (Other tests quarantine jobs on purpose in this shared worker; those are kept, as health.spec.ts says.)
      await expect.poll(async () => String((await (await context.request.get('http://127.0.0.1:3101/ready')).json() as { lastFailure: unknown }).lastFailure ?? '')).not.toMatch(/foundation-worker/u);
      await expect.poll(fuelDeliveries).toEqual([1, 2].map(version => ({ version, status: 'quarantined', error: 'Unsupported foundation event type or schema version.' })));
      await info.attach('fuel-foundation-boundary', { body: JSON.stringify({ fuelDeliveries: await fuelDeliveries(), readinessBeforeRecovery: { httpStatus: before.status(), body: await before.json() }, recovery: await recoveredDelivery(), sharedWorkerPid: process.env.E2E_SHARED_WORKER_PID }), contentType: 'application/json' });
    } finally { await queueInspector.end(); }
  } finally { await context.close(); await owner.close(); await pool.end(); }
});

for (const route of ['pay', 'workforce'] as const) test(`FE02 confirmed session loss clears ${route} data and submission controls`, async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, `fe02-${route}-denial`), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), `fe02-${route}-denial-worker`); await published(pool, target, employee);
  const context = await actorContext(browser, employee), page = await context.newPage();
  let release = () => {}, fetched = () => {}, finished = () => {};
  const held = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { fetched = resolve; }), delivered = new Promise<void>(resolve => { finished = resolve; });
  try {
    await page.goto(`/${route}?location=${loc}`);
    const action = route === 'pay' ? 'Send request' : 'I forgot to clock in or out';
    const refresh = route === 'pay' ? 'Refresh' : 'Refresh';
    await expect(page.getByRole('button', { name: action, exact: true })).toBeVisible();
    await page.waitForLoadState('networkidle');
    if (route === 'pay') {
      await expect(form(page, 'Request an advance').getByLabel('Work location').locator('option')).toHaveCount(2);
      let delayed = false;
      await page.route(url => url.pathname === '/api/v1/me/pay', async intercepted => {
        if (delayed) { await intercepted.continue(); return; } delayed = true;
        const response = await intercepted.fetch({ headers: { ...intercepted.request().headers(), ...headers } }); expect(response.status()).toBe(200); fetched(); await held; await intercepted.fulfill({ response }); finished();
      });
      await page.getByRole('button', { name: refresh, exact: true }).click(); await ready;
    }
    await inspect.query('DELETE FROM bm_auth.sessions WHERE id=$1', [employee.sessionId]);
    await page.getByRole('button', { name: refresh, exact: true }).click();
    await expect(page.locator('p[role=alert]')).toContainText('submission controls have been cleared');
    await expect(page.getByRole('button', { name: action, exact: true })).toHaveCount(0);
    await expect(page.locator('form')).toHaveCount(1); // Only the retained FE-01 location selector.
    if (route === 'pay') { release(); await delivered; await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))); await expect(page.getByRole('button', { name: action, exact: true })).toHaveCount(0); await expect(page.getByRole('heading', { name: 'Own Pay', exact: true })).toHaveCount(0); }
    else await expect(page.getByRole('heading', { name: 'Planned versus recorded week', exact: true })).toHaveCount(0);
  } finally { release(); await context.close(); await pool.end(); await inspect.end(); }
});

test('FE02 5c clock in and out keeps breaks inside the running shift', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'fe02-clock'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-clock-worker'); await published(pool, target, employee);
  const context = await actorContext(browser, employee, 'UTC'), page = await context.newPage();
  try {
    await page.goto(`/workforce?location=${loc}`);
    const clock = page.getByRole('region', { name: 'Clock in / Clock out' });
    await expect(clock.getByText(/Started .* ago/u)).toBeVisible();
    await clock.getByRole('button', { name: 'Clock in', exact: true }).click();
    await expect(clock.getByText(/On shift ·/u)).toBeVisible();
    await expect(clock.getByRole('button', { name: 'Clock in', exact: true })).toHaveCount(0);
    await page.reload();
    await expect(clock.getByText(/On shift ·/u)).toBeVisible();
    await clock.getByRole('button', { name: 'Start break', exact: true }).click();
    await expect(clock.getByText('On break since')).toBeVisible();
    await clock.getByRole('button', { name: 'End break', exact: true }).click();
    await expect(clock.getByText(/On shift ·/u)).toBeVisible();
    await page.waitForTimeout(1500);
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/me/time-logs' && response.request().method() === 'POST');
    await clock.getByRole('button', { name: 'Clock out', exact: true }).click();
    expect((await saved).status()).toBe(201);
    await expect(page.getByRole('status').filter({ hasText: 'Clocked out. Your time is saved.' })).toBeVisible();
    // The shift now has its time, so it is not offered again.
    await expect(clock.getByText('Not clocked in')).toBeVisible();
    const logs = await (await context.request.get('/api/v1/me/time-logs', { headers })).json() as { items: unknown[] };
    expect(logs.items.length).toBeGreaterThan(0);
  } finally { await context.close(); await pool.end(); }
});

test('FE02 5d hours form shows the problem beside the field', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'fe02-field-errors'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-field-errors-worker'); await published(pool, target, employee);
  const context = await actorContext(browser, employee, 'UTC'), page = await context.newPage();
  try {
    let letShiftsIn = (): void => undefined; const held = new Promise<void>(resolve => { letShiftsIn = resolve; });
    await page.route('**/api/v1/me/schedule?**', async route => { await held; await route.continue(); });
    await page.goto(`/workforce?location=${loc}`); await page.getByRole('button', { name: 'I forgot to clock in or out' }).click(); const time = form(page, 'Enter your time');
    // The form comes with its shifts, so the shift's times never replace what was typed.
    await expect(time).toHaveCount(0); await expect(page.getByText('Loading your shifts…')).toBeVisible(); letShiftsIn();
    expect(await time.getByRole('combobox', { name: 'Shift', exact: true }).inputValue()).not.toBe('');
    await time.getByLabel('Start', { exact: true }).fill('2026-11-07T09:00'); await time.getByLabel('End', { exact: true }).fill('2026-11-07T08:00');
    await time.getByRole('button', { name: 'Send for approval' }).click();
    const end = time.getByLabel('End', { exact: true });
    await expect(end).toHaveAttribute('aria-invalid', 'true');
    await expect(time.locator('.field-error')).toHaveText('The end must be after the start.');
    await expect(end).toBeFocused();
    await time.getByLabel('End', { exact: true }).fill('2026-11-07T10:00'); await time.getByLabel('Break start (optional)').fill('2026-11-07T09:30');
    await time.getByRole('button', { name: 'Send for approval' }).click();
    await expect(time.getByLabel('Break end (optional)')).toHaveAttribute('aria-invalid', 'true');
    await expect(time.locator('.field-error')).toHaveCount(1);
  } finally { await context.close(); await pool.end(); }
});

test('FE02 clock in and out under temporary coverage sends an unscheduled-work request', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'fe02-clock-coverage'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'fe02-clock-coverage-worker');
  await grantTemporaryCoverage(pool, target, employee, loc);
  const context = await actorContext(browser, employee, 'UTC'), page = await context.newPage();
  try {
    await page.goto(`/workforce?location=${loc}`);
    const clock = page.getByRole('region', { name: 'Clock in / Clock out' });
    await expect(clock.getByText('Your temporary coverage is on now')).toBeVisible();
    await clock.getByRole('button', { name: 'Clock in', exact: true }).click();
    await expect(clock.getByText(/On shift ·/u)).toBeVisible();
    await page.waitForTimeout(1500);
    const sent = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/me/unscheduled-work' && response.request().method() === 'POST');
    await clock.getByRole('button', { name: 'Clock out', exact: true }).click();
    expect((await sent).status()).toBe(201);
    await expect(page.getByRole('status').filter({ hasText: 'sent to a manager for approval' })).toBeVisible();
  } finally { await context.close(); await pool.end(); }
});
