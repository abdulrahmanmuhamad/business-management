import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { configureEbt, createScheduleVersion, getCalendarPattern, publishScheduleVersion, setCalendarPattern } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

// Owner, 14 Nov 2026: EBT by shift on the EBT tab, a photo of the slip required, counted in payouts, history for the owner.
const overflows = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

test('An employee adds EBT with a photo to their shift; others see it read only; the owner sees it in payouts and the history', async ({ browser }) => {
  test.setTimeout(180_000);
  const pool = runtimePool();
  const target = await createHttpTenant(pool, 'Synthetic EBT shifts'), location = target.locations[0] ?? '';
  const alice = await createTenantActor(pool, target, 'employee', [location], 'ebt-alice');
  const bob = await createTenantActor(pool, target, 'employee', [location], 'ebt-bob');
  await configureEbt(pool, { sessionId: target.owner.sessionId, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  const today = (await getCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: location, fromDate: '2030-01-01', throughDate: '2030-01-01' })).today;
  // Both are on shift now, a short shift inside one shift of the pattern.
  const start = Math.floor(Date.now() / 60_000) * 60_000 - 50 * 60_000, end = start + 100 * 60_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, 'Z');
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic EBT', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    idempotencyKey: randomUUID(), assignments: [alice, bob].map((person) => ({ employeeLocationId: person.employeeLocationIds[0] ?? '', localDate: iso(start).slice(0, 10),
      localStartAt: iso(start).slice(0, 19), localEndAt: iso(end).slice(0, 19), resolvedStartAt: iso(start), resolvedEndAt: iso(end),
      startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false })) });
  // The shift pattern comes after the published shifts (a calendar location no longer takes builder schedules).
  await setCalendarPattern(pool, { sessionId: target.owner.sessionId, locationId: location, effectiveFrom: today, expectedVersion: 0, shifts: [
    { label: 'Morning', start: '00:00', end: '12:00', staff_needed: 2, duties: [] },
    { label: 'Evening', start: '12:00', end: '00:00', staff_needed: 2, duties: [] }] });
  const aliceContext = await actorContext(browser, alice), bobContext = await actorContext(browser, bob), owner = await actorContext(browser, target.owner);
  try {
    const page = await aliceContext.newPage(); await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/operations?location=${location}&module=ebt`);
    const ebt = page.getByRole('region', { name: 'EBT', exact: true });
    await expect(ebt.getByRole('heading', { name: /^EBT · /u })).toBeVisible();
    const mine = ebt.getByRole('article').filter({ hasText: 'Your shift' });
    await expect(mine).toHaveCount(1);
    await expect(ebt.getByRole('article')).toHaveCount(2);
    await expect(ebt.getByRole('article').filter({ hasText: 'Not entered' })).toHaveCount(1);
    expect(await overflows(page)).toBe(false);

    // Add EBT: Save stays off until the slip photo is ready.
    await mine.getByRole('button', { name: /\+ Add EBT/u }).click();
    const dialog = page.getByRole('dialog', { name: 'Add EBT' });
    await dialog.getByLabel('EBT amount', { exact: true }).fill('186.40');
    await expect(dialog.getByRole('button', { name: 'Save EBT', exact: true })).toBeDisabled();
    const jpeg = Buffer.from(await page.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 200; canvas.height = 300;
      const paint = canvas.getContext('2d'); if (paint === null) throw new Error('No canvas');
      paint.fillStyle = '#fbfbf8'; paint.fillRect(0, 0, 200, 300); paint.fillStyle = '#222'; paint.font = '20px sans-serif'; paint.fillText('EBT 186.40', 20, 60);
      const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.8); });
      if (blob === null) throw new Error('No JPEG');
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }));
    await dialog.getByLabel('EBT slip: choose photos', { exact: true }).setInputFiles([{ name: 'ebt.jpg', mimeType: 'image/jpeg', buffer: jpeg }]);
    await expect(dialog.getByRole('status').filter({ hasText: '✓ Ready' })).toHaveCount(1, { timeout: 60_000 });
    expect(await overflows(page)).toBe(false);
    await dialog.getByRole('button', { name: 'Save EBT', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("EBT saved. It is added to this day's payouts.")).toBeVisible();
    await expect(ebt.getByText('$186.40', { exact: true }).first()).toBeVisible();
    await expect(mine).toContainText('(you)');
    await expect(mine.getByRole('button', { name: 'Change EBT $186.40', exact: true })).toBeVisible();
    await expect(mine.getByRole('button', { name: /Open photo 1/u })).toBeVisible();
    expect(await overflows(page)).toBe(false);

    // Bob works the same shift: he sees Alice's entry read only and can add his own.
    const bobPage = await bobContext.newPage(); await bobPage.setViewportSize({ width: 390, height: 844 });
    await bobPage.goto(`/operations?location=${location}&module=ebt`);
    const bobShift = bobPage.getByRole('region', { name: 'EBT', exact: true }).getByRole('article').filter({ hasText: 'Your shift' });
    await expect(bobShift).toContainText('$186.40');
    await expect(bobShift.getByText('View only', { exact: true })).toBeVisible();
    await expect(bobShift.getByRole('button', { name: /Change EBT/u })).toHaveCount(0);
    await expect(bobShift.getByRole('button', { name: /\+ Add EBT/u })).toBeVisible();
    // Bob cannot open Alice's entry in the other shift either: no Add button where he is not scheduled.
    await expect(bobPage.getByRole('region', { name: 'EBT', exact: true }).getByRole('article').filter({ hasNotText: 'Your shift' }).getByRole('button', { name: /\+ Add EBT/u })).toHaveCount(0);

    // The owner: the EBT counts in payouts, can change Alice's entry, and has the history.
    const ownerPage = await owner.newPage(); await ownerPage.setViewportSize({ width: 1280, height: 900 });
    await ownerPage.goto(`/operations?location=${location}&date=${today}&module=cash`);
    const inPayouts = ownerPage.getByRole('region', { name: 'Payouts', exact: true });
    await expect(inPayouts).toContainText('$186.40');
    await ownerPage.goto(`/operations?location=${location}&date=${today}&module=ebt`);
    const ownerEbt = ownerPage.getByRole('region', { name: 'EBT', exact: true });
    await expect(ownerEbt.getByRole('button', { name: 'Change EBT $186.40', exact: true })).toBeVisible();
    const history = ownerPage.getByRole('region', { name: 'EBT history' });
    await expect(history.getByRole('heading', { name: 'EBT by month', exact: true })).toBeVisible();
    await expect(history.getByRole('img', { name: /EBT by month:/u })).toBeVisible();
    const totalChip = history.getByRole('button', { name: 'Total', exact: true });
    await expect(totalChip).toHaveAttribute('aria-pressed', 'true');
    await totalChip.click();
    await expect(totalChip).toHaveAttribute('aria-pressed', 'false');
    await expect(history.getByRole('heading', { name: 'Compare months', exact: true })).toBeVisible();
    const table = history.getByRole('table').first();
    await expect(table.getByRole('columnheader', { name: 'Morning', exact: true })).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Evening', exact: true })).toBeVisible();
    await expect(table).toContainText('$186.40');
    await table.getByRole('button', { name: /so far/u }).click();
    await expect(history.getByRole('table').nth(1)).toContainText('$186.40');

    // The owner changes the amount; Alice sees it was changed.
    await ownerEbt.getByRole('button', { name: 'Change EBT $186.40', exact: true }).click();
    const change = ownerPage.getByRole('dialog', { name: 'Change EBT' });
    await change.getByLabel('EBT amount', { exact: true }).fill('190.00');
    await change.getByRole('button', { name: 'Save EBT', exact: true }).click();
    await expect(change).toHaveCount(0);
    await page.reload();
    await expect(mine).toContainText('$190.00');
    await expect(mine).toContainText(/changed by/u);

    // Phone: the owner's history stays inside the screen.
    await ownerPage.setViewportSize({ width: 390, height: 844 });
    await ownerPage.reload();
    await expect(ownerPage.getByRole('region', { name: 'EBT history' }).getByRole('heading', { name: 'Monthly table', exact: true })).toBeVisible();
    expect(await overflows(ownerPage)).toBe(false);
  } finally {
    await Promise.all([aliceContext.close(), bobContext.close(), owner.close()]);
  }
});
