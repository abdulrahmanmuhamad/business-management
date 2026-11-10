import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion, createPermanentVendor, createSafeDrop } from '@bm/database';
import { createHttpTenant, createTenantActor, grantOperations, runtimePool, inspectionPool } from './bm013-http-helpers';
import { monday, moveDate } from '../../apps/web/lib/employee-presentation';

for (const width of [390, 440, 768, 1280]) test(`FE02 visual acceptance navigation, compact Home, vendor and POS ${width}`, async ({ browser }, info) => {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Synthetic FE02 visual review');
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'Sam');
  const location = target.locations[0], now = new Date(), date = now.toISOString().slice(0, 10), week = monday(date);
  const context = await browser.newContext({ viewport: { width, height: 956 }, timezoneId: 'UTC' });
  const page = await context.newPage();
  try {
    for (const [index, locationId] of target.locations.slice(0, 2).entries()) {
      await grantOperations(pool, target, employee, locationId, ['view', 'create', 'edit', 'cancel']);
      const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Synthetic visual review shifts', idempotencyKey: randomUUID() });
      const relation = employee.employeeLocationIds[index]; if (!relation) throw Error('Missing fixture employee location');
      const dates = index === 0 ? [...new Set([date, week])] : [1, 2, 3, 4, 5, 6].map(offset => moveDate(week, offset)).filter(day => day !== date).slice(0, 2);
      await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
        assignments: dates.map(day => { const start = day === date && index === 0 ? day + 'T00:00:00' : day + 'T08:00:00'; const end = day === date && index === 0 ? moveDate(day, 1) + 'T00:00:00' : day + 'T16:00:00'; return { employeeLocationId: relation, localDate: day, localStartAt: start, localEndAt: end, resolvedStartAt: start + 'Z', resolvedEndAt: end + 'Z', startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations', 'pos_report'], overlapApproved: false }; }), idempotencyKey: randomUUID() });
    }
    const vendor = await createPermanentVendor(pool, { sessionId: target.owner.sessionId, pathLocationId: location, name: 'Synthetic existing supplier', locationIds: [location], idempotencyKey: randomUUID() });
    await createSafeDrop(pool, { sessionId: employee.sessionId, locationId: location, category: 'Reg Safe', occurredAt: now.toISOString(), pncMachineId: null, amount: { currency: 'USD', minorUnits: '12345' }, idempotencyKey: randomUUID() });
    const email = (await inspect.query<{ email: string }>('SELECT email FROM bm_auth.users WHERE id=$1', [employee.userId])).rows[0]?.email; if (!email) throw Error('Missing fixture email');
    await page.goto('/sign-in'); await page.getByLabel('Email address').fill(email); await page.getByRole('button', { name: 'Send one-time code' }).click(); await expect(page.getByText('A one-time code was sent')).toBeVisible();
    const captured = await page.request.get('/api/test/otp?email=' + encodeURIComponent(email), { headers: { authorization: 'Bearer ' + process.env.AUTH_TEST_CAPTURE_TOKEN } }); expect(captured.status()).toBe(200);
    await page.getByLabel('One-time code').fill((await captured.json() as { otp: string }).otp); await page.getByRole('button', { name: 'Verify and sign in' }).click(); await expect(page).not.toHaveURL(/sign-in/u);
    const routes = ['/', '/operations', '/my-entries', '/schedule', '/workforce', '/pay', '/pos', '/notifications', '/account/security'];
    for (const [index, route] of routes.entries()) {
      await page.goto(route + '?location=' + location); await expect(page.locator('main h1').first()).toBeVisible();
      const navigation = page.getByRole('navigation', { name: 'Employee navigation', exact: true });
      if (width <= 1024) {
        await expect(navigation).toBeVisible(); await expect(navigation.getByRole('link')).toHaveText(['Home', 'Transactions', 'Schedule', 'My Pay']);
        await expect(navigation.getByRole('button')).toHaveText('More');
        await expect(navigation.locator('[aria-current="page"]')).toHaveCount(1);
        expect(await navigation.evaluate(el => Math.round(el.getBoundingClientRect().bottom))).toBe(956);
        const main = await page.locator('main').evaluate(el => ({ padding: parseFloat(getComputedStyle(el).paddingBottom), scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
        expect(main.padding).toBeGreaterThanOrEqual(80); expect(main.scroll).toBe(main.client);
      } else await expect(navigation).toBeHidden();
      if (route === '/') {
        await expect(page.getByText('Operational source details', { exact: true })).toHaveCount(0);
        await expect(page.getByText('Loading your shifts…')).toHaveCount(0); await expect(page.getByRole('link', { name: 'Upload POS', exact: true })).toBeVisible();
        await expect(page.getByLabel('Published weekly summary')).toBeVisible();
        const summary = await page.getByLabel('Published weekly summary').boundingBox(); if (!summary) throw Error('Missing weekly summary'); expect(summary.height).toBeLessThan(230);
        await expect(page.getByRole('heading', { name: 'Your next steps', exact: true })).toBeVisible();
      }
      if (route === '/pos') {
        // An employee on a POS shift uploads without choosing a shift: the schedule assigns the duty.
        await expect(page.getByText('The requested schedule scope was not found.')).toHaveCount(0);
        await expect(page.getByLabel(/Responsible/u)).toHaveCount(0); await expect(page.getByRole('button', { name: 'Upload & submit report' })).toBeVisible();
      }
      if (route === '/operations') {
        await expect(page.getByRole('heading', { name: 'New Vendor', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Add Vendor', exact: true })).toHaveCount(0);
      }
      if (route === '/schedule') { await expect(page.getByText('Loading published schedule…')).toHaveCount(0); await expect(page.getByText(/Coming soon/u)).toHaveCount(0); }
      await page.screenshot({ path: info.outputPath(`employee-${index}-${width}.png`), fullPage: true });
      if (width <= 1024) {
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const last = page.locator('main a[href]:visible, main button:not(:disabled):visible, main input:not(:disabled):visible').last();
        if (await last.count()) {
          const rect = await last.boundingBox(), bar = await navigation.boundingBox();
          if (!rect || !bar) throw Error('Missing last control or navigation bounds');
          expect(rect.y + rect.height).toBeLessThanOrEqual(bar.y);
        }
      }
    }
    if (width <= 1024) {
      const trigger = page.getByRole('button', { name: 'Open navigation menu', exact: true }); await trigger.focus(); await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Navigation menu', exact: true }); await expect(dialog).toBeVisible(); await expect(dialog.getByRole('link', { name: 'My hours', exact: true })).toBeVisible(); await page.keyboard.press('Escape'); await expect(trigger).toBeFocused();
    }
    await page.goto(`/operations?location=${location}&date=${date}&module=pos#upload-pos`);
    // This employee is on a live shift that carries the POS duty, so the upload form is available.
    const upload = page.locator('#upload-pos'); await expect(upload.getByRole('heading', { name: 'Today’s POS report', exact: true })).toBeVisible(); await expect(upload.getByLabel('POS report file')).toBeEnabled();
    await page.screenshot({ path: info.outputPath(`pos-upload-${width}.png`), fullPage: true });
    await page.goto(`/operations?location=${location}&date=${date}&module=cash#new-payout`);
    const payout = page.locator('form#new-payout'), choice = payout.getByRole('combobox', { name: 'Permanent vendor', exact: true });
    await expect(choice.locator('option', { hasText: 'Synthetic existing supplier' })).toHaveCount(1);
    await payout.getByLabel('Other vendor name', { exact: true }).fill('SHOULD NEVER BE SENT'); await choice.selectOption(vendor.id); await expect(payout.getByLabel('Other vendor name', { exact: true })).toHaveCount(0);
    await choice.selectOption(''); await expect(payout.getByLabel('Other vendor name', { exact: true })).toHaveValue(''); await expect(payout.getByLabel('Other vendor name', { exact: true })).toHaveAttribute('required', '');
    await payout.getByLabel('Other vendor name', { exact: true }).fill('Synthetic Other supplier'); await choice.selectOption(vendor.id);
    await payout.getByRole('combobox', { name: 'Method', exact: true }).selectOption('Check'); await payout.getByLabel('Check number', { exact: true }).fill('SHOULD CLEAR'); await payout.getByRole('combobox', { name: 'Method', exact: true }).selectOption('Cash'); await expect(payout.getByLabel('Check number', { exact: true })).toHaveCount(0);
    await payout.getByLabel('Amount', { exact: true }).fill('12.34'); await payout.getByLabel('Invoice number', { exact: true }).fill('SYN-FE02-VENDOR');
    const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/v1/locations/${location}/payouts`); await payout.getByRole('button', { name: 'Save Payout', exact: true }).click(); const response = await saved; expect(response.status()).toBe(201);
    const payload = response.request().postDataJSON() as Record<string, unknown>; expect(payload.vendor_id).toBe(vendor.id); expect(payload).not.toHaveProperty('other_name'); expect(payload).not.toHaveProperty('check_number'); const record = await response.json() as { id: string };
    const read = await page.request.get(`/api/v1/locations/${location}/payouts/${record.id}`); expect(read.status()).toBe(200); expect(await read.json()).toMatchObject({ vendor_id: vendor.id, amount: { currency: 'USD', minor_units: '1234' } });
    await choice.selectOption(''); await payout.getByLabel('Other vendor name', { exact: true }).fill('Synthetic Other supplier'); await payout.getByRole('combobox', { name: 'Method', exact: true }).selectOption('Check'); await expect(payout.getByLabel('Check number', { exact: true })).toHaveValue('');
    await payout.getByLabel('Check number', { exact: true }).fill('SYN-OTHER-01'); await payout.getByLabel('Amount', { exact: true }).fill('4.56'); await payout.getByLabel('Invoice number', { exact: true }).fill('SYN-FE02-OTHER');
    if (width < 768) {
      await page.setViewportSize({ width, height: 500 }); await payout.getByLabel('Other vendor name', { exact: true }).focus(); await payout.getByLabel('Other vendor name', { exact: true }).evaluate(el => el.scrollIntoView({ block: 'center' }));
      const input = await payout.getByLabel('Other vendor name', { exact: true }).boundingBox(), bar = await page.getByRole('navigation', { name: 'Employee navigation', exact: true }).boundingBox();
      if (!input || !bar) throw Error('Missing focused control geometry'); expect(input.y + input.height).toBeLessThan(bar.y);
      await page.screenshot({ path: info.outputPath(`reduced-viewport-input-${width}.png`) }); await page.setViewportSize({ width, height: 956 });
    }
    const otherSaved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/v1/locations/${location}/payouts`); await payout.getByRole('button', { name: 'Save Payout', exact: true }).click(); const otherResponse = await otherSaved; expect(otherResponse.status()).toBe(201);
    const otherPayload = otherResponse.request().postDataJSON() as Record<string, unknown>; expect(otherPayload).toMatchObject({ method: 'Check', other_name: 'Synthetic Other supplier', check_number: 'SYN-OTHER-01' }); expect(otherPayload).not.toHaveProperty('vendor_id');
    const otherRecord = await otherResponse.json() as { id: string }; const otherRead = await page.request.get(`/api/v1/locations/${location}/payouts/${otherRecord.id}`); expect(otherRead.status()).toBe(200); expect(await otherRead.json()).toMatchObject({ other_name: 'Synthetic Other supplier', amount: { currency: 'USD', minor_units: '456' } });
    await info.attach('persisted-vendor-and-authority', { body: JSON.stringify({ email, tenant: target.tenantId, location, date, payload, record, pos: 'employee on a live shift with the POS duty sees the upload form' }), contentType: 'application/json' });
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});
