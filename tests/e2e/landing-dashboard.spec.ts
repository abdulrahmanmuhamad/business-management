import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { applyLocationOperationsPreset, commitEntryPhotoContent, configureLottery, readLotteryDay, saveFuelLedgerDay, saveFuelLedgerSettings, saveLotteryDay, setFuelLedgerStart, startEntryPhotoIntake } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 15 Nov 2026: the landing page for owners and managers (phone first), the sales chart and past-sales upload.
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const day = (today: string, offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

test('Landing: owner phone and desktop, one location in full, manager without advances, sales and past sales', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Landing'), [a, b] = target.locations;
  const owner = target.owner.sessionId;
  await configureLottery(pool, { sessionId: owner, locationId: a ?? '', enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  const today = (await readLotteryDay(pool, { sessionId: owner, locationId: a ?? '', businessDate: '2026-01-01' })).today;
  // Report photos are saved with the numbers.
  const photo = async () => {
    const checksum = 'e'.repeat(64);
    const intake = await startEntryPhotoIntake(pool, { sessionId: owner, locationId: a ?? '', originalFilename: 'report.jpg', declaredMediaType: 'image/jpeg',
      declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
    await commitEntryPhotoContent(pool, { sessionId: owner, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: 'image/jpeg',
      actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: 'local-private',
      storageKey: `tenants/${target.tenantId}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
    return intake.id;
  };
  for (const [offset, register, actual] of [[-3, 10_000, 10_000], [-1, 123_600, 124_000]] as const) {
    const businessDate = day(today, offset);
    await saveLotteryDay(pool, { sessionId: owner, locationId: a ?? '', businessDate, expectedVersion: 0, lottoRegister: register, lottoActual: actual,
      scratchRegister: null, payoutRegister: 31_000, payoutActual: 31_000, machinePhotos: [await photo()], registerPhotos: [await photo()] });
  }
  await saveFuelLedgerSettings(pool, { sessionId: owner, locationId: a ?? '', expectedVersion: 0, dieselEnabled: false, midMode: 'none', capacities: { regular: 10_000, premium: 4_000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId: owner, locationId: a ?? '', starts: [{ product: 'regular', start_date: day(today, -2), opening: 6_200 }, { product: 'premium', start_date: day(today, -2), opening: 900 }] });
  await saveFuelLedgerDay(pool, { sessionId: owner, locationId: a ?? '', businessDate: day(today, -2), entries: [
    { product: 'regular', field: 'sold', value: 2_000 }, { product: 'regular', field: 'closing', value: 4_200 },
    { product: 'premium', field: 'sold', value: 300 }, { product: 'premium', field: 'closing', value: 600 }] });
  const manager = await createTenantActor(pool, target, 'manager', [a ?? ''], 'Landing manager');
  await applyLocationOperationsPreset(pool, { sessionId: owner, locationId: a ?? '', membershipId: manager.membershipId ?? '', kind: 'manager',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  try {
    const ownerContext = await actorContext(browser, target.owner, 'UTC'), page = await ownerContext.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/?location=all');
    await expect(page.getByRole('heading', { name: 'Your business today', level: 1 })).toBeVisible();
    const needs = page.getByRole('region', { name: 'Needs you' });
    await expect(needs).toContainText('Lottery day totals missing');
    await expect(needs).toContainText('Fuel closing missing');
    await expect(needs).not.toContainText(day(today, 0));
    await expect(page.getByRole('link', { name: /Landing location A/u }).first()).toBeVisible();
    await expect(page.getByText('More for restaurants arrives with the restaurant pages.')).toBeVisible();
    expect(await noSideScroll(page)).toBe(true);
    await page.screenshot({ path: info.outputPath('owner-all-phone.png'), fullPage: true });

    await page.goto(`/?location=${a}`);
    await expect(page.getByRole('heading', { name: 'Landing location A', level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Missing from before' })).toContainText('Lottery day totals missing');
    const todayCard = page.getByRole('region', { name: "Today's entries" });
    await expect(todayCard).toContainText(/In progress · \d of \d/u);
    await expect(todayCard).not.toContainText('Missing');
    // No POS day report has been sent at this store yet, so there is no POS row (tests/e2e/pos-reports.spec.ts).
    await expect(todayCard).not.toContainText('POS');
    const money = page.getByRole('region', { name: 'Over / short' });
    await expect(money).toContainText('1,240.00');
    await expect(money).toContainText('+4.00');
    await expect(page.getByRole('region', { name: 'Tanks now' }).last()).toContainText('Premium');
    await expect(page.getByRole('region', { name: 'Sales' })).toBeVisible();
    await page.getByRole('region', { name: 'Sales' }).getByRole('button', { name: 'Inside sales' }).click();
    await expect(page.getByRole('region', { name: 'Sales' }).getByRole('img', { name: /Inside sales per day/u })).toBeVisible();
    await expect(page.getByRole('link', { name: /Advances/u })).toBeVisible();
    expect(await noSideScroll(page)).toBe(true);
    await page.screenshot({ path: info.outputPath('owner-one-phone.png'), fullPage: true });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/?location=all');
    await expect(page.getByRole('region', { name: 'Locations' })).toContainText('Landing location B');
    await page.screenshot({ path: info.outputPath('owner-all-desktop.png'), fullPage: true });
    await page.goto(`/?location=${a}`);
    await expect(page.getByRole('region', { name: 'Money out' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('owner-one-desktop.png'), fullPage: true });

    // The full chart: switches and zoom; dollars come from the POS day reports, gallons from the Fuel page.
    await page.goto(`/sales?location=${a}`);
    const chart = page.getByRole('region', { name: 'Landing location A' });
    await expect(chart.getByRole('img', { name: /Total sales per day/u })).toBeVisible();
    await chart.getByRole('button', { name: 'Gas sales' }).click();
    await chart.getByRole('button', { name: 'Show: Gallons' }).click();
    await expect(chart.getByRole('img', { name: /Gallons sold per day/u })).toBeVisible();
    await chart.getByRole('button', { name: 'Months' }).click();
    await expect(chart.getByRole('img', { name: /Gallons sold per month/u })).toBeVisible();
    await chart.getByRole('button', { name: 'Gallons: By grade' }).click();
    // On the first two days of a year the gallons above are in last year: the chart of every year shows them.
    const lastYear = day(today, -2).slice(0, 4) !== today.slice(0, 4);
    if (lastYear) await chart.getByRole('button', { name: 'Years' }).click();
    await expect(chart).toContainText('Regular');
    if (lastYear) await chart.getByRole('button', { name: 'Months' }).click();
    await chart.getByRole('button', { name: 'Show: $' }).click();
    await expect(chart.getByRole('img', { name: /Gas sales per month/u })).toBeVisible();

    // Past sales: check a file, add the rows that are ready, undo.
    await page.goto('/sales-history');
    const csv = `date,location,inside_sales,gas_sales,gal_regular,gal_mid,gal_premium,gal_diesel,period\n${day(today, -365)},Landing location A,3120.45,8410.20,1820,,420,,day\n2025-02-30,Landing location A,1,,,,,,\n`;
    await page.locator('input[type=file]').setInputFiles({ name: 'past.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await expect(page.getByText('✓ 1 rows ready', { exact: false })).toBeVisible();
    await expect(page.getByText(/1 row has a problem/u)).toBeVisible();
    await page.getByRole('button', { name: 'Add 1 rows' }).click();
    await expect(page.getByText(/Added 1 rows to history/u)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Past uploads' })).toContainText('past.csv');
    await page.getByRole('button', { name: 'Undo' }).click();
    await page.getByRole('button', { name: 'Undo this upload?' }).click();
    await expect(page.getByText('past.csv was undone.')).toBeVisible();
    await ownerContext.close();

    const managerContext = await actorContext(browser, manager, 'UTC'), mine = await managerContext.newPage();
    await mine.setViewportSize({ width: 390, height: 844 });
    await mine.goto(`/?location=${a}`);
    await expect(mine.getByRole('region', { name: "Today's entries" })).toBeVisible();
    await expect(mine.getByRole('region', { name: /People today/u })).toBeVisible();
    await expect(mine.getByText(/Advances/u)).toHaveCount(0);
    expect((await mine.request.get('/api/v1/sales-history')).ok()).toBe(false);
    await mine.screenshot({ path: info.outputPath('manager-phone.png'), fullPage: true });
    await managerContext.close();
    void b;
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
