import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';
import { applyLocationOperationsPreset, createSafeDrop, saveCashStart } from '../../packages/database/dist/index.js';
import { randomUUID } from 'node:crypto';

// Owner, 16 Nov 2026: Cash reconciliation and Money transfers from the approved canvas.
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('Cash reconciliation: start, pickup, weekend to PNC, transfer, manager access', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Cash');
  const [a = '', b = ''] = target.locations;
  const manager = await createTenantActor(pool, target, 'manager', [a], 'Cash manager');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: a, membershipId: manager.membershipId ?? '', kind: 'manager',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const ownerContext = await actorContext(browser, target.owner, 'UTC'), page = await ownerContext.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/cash?location=${a}`);
  await expect(page.getByRole('heading', { name: 'Cash reconciliation', level: 1 })).toBeVisible();

  // First time: the owner sets the starting balance.
  const start = page.getByRole('region', { name: 'Set the starting balance' });
  await start.getByLabel("1's and 5's on hand").fill('250');
  await start.getByLabel('Weekend Safe Drop on hand').fill('0');
  await page.screenshot({ path: info.outputPath('setup.png'), fullPage: true });
  await start.getByRole('button', { name: 'Start tracking' }).click();
  await expect(page.getByText('Tracking started.')).toBeVisible();

  for (const [category, cents] of [['Liquid Cash', '32000'], ['Reg Safe', '41500']] as const) {
    await createSafeDrop(pool, { sessionId: target.owner.sessionId, locationId: a, occurredAt: new Date(Date.now() - 60_000).toISOString(), category,
      pncMachineId: null, amount: { currency: 'USD', minorUnits: cents }, idempotencyKey: randomUUID() });
  }
  await page.reload();
  await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
  const balance = page.getByRole('region', { name: "1's and 5's on hand" });
  await expect(balance).toContainText('$570.00');

  // Part of it is picked up; the rest stays.
  await balance.getByRole('button', { name: 'Record pickup' }).click();
  const sheet = page.getByRole('dialog', { name: /Record pickup/u });
  await sheet.getByText('Part of it', { exact: true }).click();
  await sheet.getByRole('textbox', { name: 'Amount', exact: true }).fill('300');
  await expect(sheet.getByText('Please take a photo of the cash or deposit slip for documentation.')).toBeVisible();
  await page.screenshot({ path: info.outputPath('pickup.png') });
  await sheet.getByRole('button', { name: 'Save pickup of $300.00' }).click();
  await expect(page.getByText('Pickup saved.')).toBeVisible();
  await expect(balance).toContainText('$270.00');
  await expect(page.getByRole('region', { name: 'Pickup history' })).toContainText('$570.00 → $270.00');
  await page.screenshot({ path: info.outputPath('ones.png'), fullPage: true });
  expect(await noSideScroll(page)).toBe(true);

  // Weekend: the Monday warning, then Convert to PNC.
  await page.getByRole('button', { name: 'Weekend Safe Drop', exact: true }).click();
  const weekend = page.getByRole('region', { name: 'Weekend money on hand' });
  await expect(weekend).toContainText('$415.00');
  await expect(weekend).toContainText('Joins PNC on');
  await page.screenshot({ path: info.outputPath('weekend.png'), fullPage: true });
  await weekend.getByRole('button', { name: 'Convert to PNC' }).click();
  await page.getByRole('dialog', { name: 'Convert to PNC' }).getByRole('button', { name: 'Convert to PNC' }).click();
  await expect(page.getByText('Weekend money added to PNC.')).toBeVisible();
  await expect(weekend).toContainText('$0.00');
  await expect(page.getByRole('region', { name: 'History' })).toContainText('Converted to PNC');
  await expect(page.getByRole('region', { name: 'Manager access' })).toContainText('Cash manager');

  // Money transfers: A 1's and 5's → B PNC.
  await saveCashStart(pool, { sessionId: target.owner.sessionId, locationId: b, startDate: new Date().toISOString().slice(0, 10), ones: 0, weekend: 0, expectedVersion: 0, reason: null });
  await page.goto('/transfers');
  await expect(page.getByRole('heading', { name: 'Money transfers', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: '+ New transfer' }).click();
  const create = page.getByRole('dialog', { name: 'New transfer' });
  await create.getByRole('textbox', { name: 'Amount', exact: true }).fill('100');
  await expect(create).toContainText("joins Cash location B's PNC total");
  await page.screenshot({ path: info.outputPath('new-transfer.png') });
  await create.getByRole('button', { name: 'Transfer $100.00' }).click();
  await expect(page.getByText('Transfer saved.')).toBeVisible();
  const list = page.getByRole('region', { name: 'Transfers' });
  await expect(list).toContainText('Cash location A → Cash location B');
  await expect(list).toContainText('$100.00');
  await page.screenshot({ path: info.outputPath('transfers.png'), fullPage: true });
  expect(await noSideScroll(page)).toBe(true);

  // The manager sees the page at A (on by default).
  const managerContext = await actorContext(browser, manager, 'UTC'), staff = await managerContext.newPage();
  await staff.setViewportSize({ width: 390, height: 844 });
  await staff.goto(`/cash?location=${a}`);
  await expect(staff.getByRole('region', { name: "1's and 5's on hand" })).toContainText('$170.00');
  await expect(staff.getByRole('region', { name: 'Manager access' })).toHaveCount(0);
  await Promise.all([ownerContext.close(), managerContext.close()]);
});
