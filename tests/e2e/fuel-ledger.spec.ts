import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, mutationHeaders, runtimePool } from './bm013-http-helpers';

// Owner, 13 Nov 2026: one Fuel page for everyone. Employees on shift enter the last 7 days; the table is view only for them.
const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };

test('An employee enters sales with the Mid grade split; the table is view only; the owner downloads the month', async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool();
  const target = await createHttpTenant(pool, 'Synthetic fuel ledger'), location = target.locations[0] ?? '';
  const employee = await createTenantActor(pool, target, 'employee', [location], 'fuel-worker');
  const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(now - 3600_000).toISOString(), end = new Date(now + 7 * 3600_000).toISOString();
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic fuel', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: employee.employeeLocationIds[0] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
      resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }] });
  const owner = await actorContext(browser, target.owner), worker = await actorContext(browser, employee);
  const root = `/api/v1/locations/${location}/fuel-ledger`;
  try {
    const today = (await (await owner.request.get(`${root}?through=2026-01-01`, { headers })).json() as { today: string }).today;
    const tenDaysAgo = new Date(Date.parse(`${today}T00:00:00Z`) - 10 * 86_400_000).toISOString().slice(0, 10);
    expect((await owner.request.put(`${root}/settings`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { expected_version: 0, diesel_enabled: false, mid_mode: 'split', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } } })).status()).toBe(200);

    // Before the starting inventory an employee waits for a manager.
    const page = await worker.newPage(); await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/operations?location=${location}&date=${today}&module=fuel`);
    const fuel = page.getByRole('region', { name: 'Fuel', exact: true });
    await expect(fuel.getByText(/Waiting for a manager to set the starting inventory/u)).toBeVisible();
    expect((await owner.request.post(`${root}/start`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { starts: [{ product: 'regular', start_date: tenDaysAgo, opening: 5000 }, { product: 'premium', start_date: tenDaysAgo, opening: 3000 }] } })).status()).toBe(200);

    // Sales with Mid grade: two thirds to Regular, one third to Premium.
    await page.reload();
    const sold = fuel.getByRole('group', { name: 'Gallons sold' });
    await sold.getByLabel('Regular', { exact: true }).fill('2,650');
    await sold.getByLabel('Mid grade', { exact: true }).fill('300');
    await sold.getByLabel('Premium', { exact: true }).fill('410');
    await expect(sold).toContainText('Regular 2,850');
    await expect(sold).toContainText('Premium 510');
    await fuel.getByRole('button', { name: "Save today's numbers", exact: true }).click();
    await expect(page.getByText('Saved. The table is updated.')).toBeVisible();
    const reconciliation = fuel.getByRole('region', { name: 'Monthly inventory reconciliation' });
    await expect(reconciliation.getByRole('row').filter({ hasText: 'today' })).toContainText('2,850');
    // View only for employees: no Edit table, no typing in the table, the explanation is read only.
    await expect(reconciliation.getByRole('button', { name: 'Edit table' })).toHaveCount(0);
    await expect(reconciliation.getByRole('table').getByRole('textbox')).toHaveCount(0);
    await expect(reconciliation.getByRole('textbox')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Phone width: every entry field stays inside its card (owner, 14 Nov 2026).
    expect(await fuel.locator('.fuel-ledger__field').evaluateAll((fields) => fields.every((field) => {
      const card = field.closest('section')?.getBoundingClientRect(), box = field.querySelector('input, strong')?.getBoundingClientRect();
      return card !== undefined && box !== undefined && box.right <= card.right + 0.5;
    }))).toBe(true);

    // Record delivery: a date picker (employees: last 7 days) and the invoice photos are required.
    await fuel.getByRole('button', { name: 'Record delivery', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Record delivery' });
    const picker = dialog.getByLabel('Delivery date', { exact: true });
    await expect(picker).toHaveValue(today);
    await expect(picker).toHaveAttribute('min', new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10));
    await expect(picker).toHaveAttribute('max', today);
    await dialog.getByLabel('Regular gross gallons', { exact: true }).fill('5,040');
    await dialog.getByLabel('Regular net gallons', { exact: true }).fill('5,000');
    await expect(dialog.getByRole('button', { name: 'Submit delivery', exact: true })).toBeDisabled();
    const noPhotos = await worker.request.post(`${root}/deliveries`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { business_date: today, items: [{ product: 'regular', gross: 5040, net: 5000 }], photos: [] } });
    expect(noPhotos.status()).toBe(422);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();

    // Days older than 7 are closed to employees.
    await page.goto(`/operations?location=${location}&date=${new Date(Date.parse(`${today}T00:00:00Z`) - 8 * 86_400_000).toISOString().slice(0, 10)}&module=fuel`);
    await expect(fuel.getByText('Only the last 7 days can be changed. Ask a manager to fix older days.')).toBeVisible();
    await expect(fuel.getByRole('button', { name: "Save this day's numbers" })).toHaveCount(0);

    // The owner downloads the month as CSV with the facility, month and product.
    const csv = await owner.request.get(`${root}/export?month=${today.slice(0, 7)}&product=regular&format=csv`, { headers });
    expect(csv.status()).toBe(200);
    const text = await csv.text();
    expect(text).toContain('Monthly Inventory Reconciliation Per Maryland Standards');
    expect(text).toContain('"Product","Regular"');
    expect(text).toContain('"2,850"');
    const pdf = await owner.request.get(`${root}/export?month=${today.slice(0, 7)}&product=regular&format=pdf`, { headers });
    expect(pdf.headers()['content-type']).toBe('application/pdf');
    expect((await pdf.body()).subarray(0, 4).toString()).toBe('%PDF');

    // Only the owner moves the start of the table (owner, 15 Nov 2026).
    const workerMove = await worker.request.put(`${root}/start`, { headers: { ...mutationHeaders(randomUUID()), ...headers },
      data: { starts: [{ product: 'regular', start_date: tenDaysAgo, opening: 1 }] } });
    expect(workerMove.ok()).toBe(false);
    const ownerPage = await owner.newPage();
    await ownerPage.setViewportSize({ width: 390, height: 844 });
    await ownerPage.goto(`/operations?location=${location}&module=fuel`);
    const start = ownerPage.getByRole('region', { name: 'Start of the table' });
    await start.getByRole('button', { name: 'Change start date' }).click();
    const twentyDaysAgo = new Date(Date.parse(`${today}T00:00:00Z`) - 20 * 86_400_000).toISOString().slice(0, 10);
    await start.getByLabel('New start date').fill(twentyDaysAgo);
    await start.getByLabel('Regular opening (gal)').fill('6000');
    // FX-06: another module and back reopens the change with the typing kept.
    const modules = ownerPage.getByRole('navigation', { name: 'Daily modules' });
    await modules.getByRole('link', { name: 'POS reports' }).click();
    await expect(start).toHaveCount(0);
    await modules.getByRole('link', { name: /Fuel/u }).click();
    await expect(start.getByLabel('Regular opening (gal)')).toHaveValue('6000');
    await expect(start.getByLabel('New start date')).toHaveValue(twentyDaysAgo);
    await start.getByRole('button', { name: 'Save new start' }).click();
    await expect(start.getByText('Start date changed.')).toBeVisible();
    await expect(start).toContainText('Regular 6,000 gal');
  } finally {
    await owner.close(); await worker.close(); await pool.end();
  }
});
