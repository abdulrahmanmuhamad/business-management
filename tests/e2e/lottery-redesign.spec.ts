import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { configureLottery } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 15 Nov 2026: Lottery redesign. The employee adds a cell, types the closing, fills the day totals and sees
// over / short worked out; the owner sees the day and the month.
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('Lottery redesign: scratch-off table, day totals with over / short, owner month view', async ({ browser }, info) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Lottery redesign'), location = target.locations[0] ?? '';
  await inspect.query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  const worker = await createTenantActor(pool, target, 'employee', [location], 'Lottery clerk');
  await configureLottery(pool, { sessionId: target.owner.sessionId, locationId: location, enabled: true, expectedVersion: 0, idempotencyKey: randomUUID() });
  try {
    const employeeContext = await actorContext(browser, worker, 'UTC'), page = await employeeContext.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/operations?location=${location}&module=lottery`);
    const lottery = page.getByRole('region', { name: 'Lottery', exact: true });
    const sections = lottery.getByRole('navigation', { name: 'Lottery sections' });
    await expect(sections.getByRole('button', { name: 'Month' })).toHaveCount(0);
    await sections.getByRole('button', { name: 'Scratch-off table' }).click();
    await lottery.getByRole('button', { name: 'Add a cell' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Cell number').fill('1');
    await dialog.getByLabel('Game name').fill('Lucky 7s');
    await dialog.getByLabel('Ticket value').fill('10');
    await dialog.getByLabel('Opening number').fill('31');
    await dialog.getByRole('button', { name: 'Add cell' }).click();
    await expect(page.getByText('Cell 1 added.')).toBeVisible();
    await lottery.getByLabel('Cell 1 closing').fill('32');
    await lottery.getByRole('button', { name: 'Save 1 closing' }).click();
    await expect(page.getByText(/does not fit/u)).toBeVisible();
    await lottery.getByLabel('Cell 1 closing').fill('28');
    await expect(lottery.locator('.lottery-scratch__total')).toContainText('$30.00');
    await lottery.getByRole('button', { name: 'Save 1 closing' }).click();
    await expect(page.getByText('Closings saved.')).toBeVisible();
    await page.screenshot({ path: info.outputPath('scratch-table.png'), fullPage: true });
    expect(await noSideScroll(page)).toBe(true);

    await sections.getByRole('button', { name: 'Day totals' }).click();
    await lottery.getByLabel('Lotto sales register').fill('1236.00');
    await lottery.getByLabel('Lotto sales actual').fill('1240.00');
    await lottery.getByLabel('Scratch-off register').fill('35.00');
    await expect(lottery.getByRole('row', { name: /Lotto sales/u })).toContainText('+$4.00');
    await expect(lottery.getByRole('row', { name: /Scratch-off/u })).toContainText('−$5.00');
    await lottery.getByRole('button', { name: 'Save day' }).click();
    await expect(page.getByText('Lottery day saved.')).toBeVisible();
    await expect(lottery.getByRole('region', { name: 'Report photos' })).toContainText('Still needed');
    await page.screenshot({ path: info.outputPath('day-totals.png'), fullPage: true });
    expect(await noSideScroll(page)).toBe(true);

    const ownerContext = await actorContext(browser, target.owner, 'UTC'), owner = await ownerContext.newPage();
    await owner.setViewportSize({ width: 1440, height: 900 });
    await owner.goto(`/operations?location=${location}&module=lottery`);
    const ownerLottery = owner.getByRole('region', { name: 'Lottery', exact: true });
    await expect(ownerLottery.getByText(/Saved by Lottery clerk/u)).toBeVisible();
    await expect(ownerLottery.getByRole('region', { name: 'Recent days' })).toContainText('−$1.00');
    await ownerLottery.getByRole('navigation', { name: 'Lottery sections' }).getByRole('button', { name: 'Month' }).click();
    await expect(ownerLottery.getByRole('region', { name: 'Every day' })).toContainText('$1,240.00');
    await expect(ownerLottery.getByRole('button', { name: 'Download CSV' })).toBeEnabled();
    await owner.screenshot({ path: info.outputPath('month.png'), fullPage: true });
    await ownerLottery.getByRole('navigation', { name: 'Lottery sections' }).getByRole('button', { name: 'Settings' }).click();
    await ownerLottery.getByLabel('Carry over a missed day').uncheck();
    await expect(owner.getByText('Lottery settings saved.')).toBeVisible();
    await Promise.all([ownerContext.close(), employeeContext.close()]);
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
