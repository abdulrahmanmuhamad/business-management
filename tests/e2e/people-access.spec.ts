import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';
import { openPersonAccess } from './owner-access-helpers';

// Owner, 22 Dec 2026: pick a person or a store, switch areas, choose the exact actions, save once.
for (const width of [1280, 390]) {
  test(`People & access at ${width}px: search by store, explanations, Choose, Undo, one save`, async ({ browser }, info) => {
    test.setTimeout(150_000);
    const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Access page [full managers]');
    const cashier = await createTenantActor(pool, target, 'employee', [target.locations[0]], 'Marcus Cashier');
    await createTenantActor(pool, target, 'manager', [target.locations[1]], 'Priya Other');
    const daniel = await createTenantActor(pool, target, 'manager', [target.locations[0], target.locations[1]], 'Daniel Both');
    const context = await actorContext(browser, target.owner), page = await context.newPage();
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    try {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/administration?location=${target.locations[0]}&view=people`);
      const people = page.getByRole('region', { name: 'People' }), find = page.getByLabel('Find a person or a store');
      await find.fill('location a');
      await people.getByRole('group', { name: 'Stores' }).getByRole('button').first().click();
      await expect(people.locator('.people__row')).toHaveCount(3);
      await expect(people.locator('.people__row').filter({ hasText: 'Daniel Both' })).toContainText('Also at');
      await expect(people.locator('.people__row').filter({ hasText: 'Marcus Cashier' })).toContainText('Only this store');
      await page.screenshot({ path: info.outputPath(`store-${width}.png`), fullPage: true });
      await people.getByRole('button', { name: 'Show all stores' }).click();
      await find.fill('nobody here'); await expect(people.getByRole('status')).toContainText('No person or store matches');
      await find.fill('');

      // A manager: explanation, switch, Choose, Undo and one save.
      const access = await openPersonAccess(page, 'Daniel Both');
      await expect(access.getByText('can use 7 of 8 areas')).toBeVisible();
      await access.getByRole('button', { name: 'What does Cash & transfers mean?' }).click();
      await expect(access.getByRole('note').filter({ hasText: 'They still can’t' })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`explain-${width}.png`) });
      await page.keyboard.press('Escape'); await expect(access.getByRole('note')).toHaveCount(0);
      await access.getByRole('switch', { name: 'Cash & transfers' }).click();
      await access.getByRole('button', { name: 'Choose what they can do in Daily operations' }).click();
      await access.getByRole('checkbox', { name: 'Approve' }).uncheck();
      await expect(access.getByRole('region', { name: 'Unsaved changes' })).toContainText('2 changes not saved');
      await page.screenshot({ path: info.outputPath(`choose-${width}.png`), fullPage: true });
      expect(await fits()).toBe(true);
      await access.getByRole('group', { name: 'Store' }).getByRole('button').nth(1).click();
      await expect(access.getByRole('alert')).toContainText('Save or undo your changes');
      let saves = 0; page.on('request', request => { if (request.method() === 'PUT' && request.url().endsWith('/person-access')) saves += 1; });
      await access.getByRole('button', { name: 'Save changes' }).click();
      await expect(access.getByRole('status')).toContainText('access is updated'); expect(saves).toBe(1);
      expect((await inspect.query("SELECT area,actions FROM bm.person_access_limits WHERE membership_id=$1", [daniel.membershipId])).rows)
        .toEqual([{ area: 'operations', actions: expect.not.arrayContaining(['approve']) }]);
      await page.reload();
      await openPersonAccess(page, 'Daniel Both');
      await expect(access.getByRole('switch', { name: 'Cash & transfers' })).not.toBeChecked(); await expect(access.locator('.access-row__level').getByText('6 of 7')).toBeVisible();

      // An employee: the default, no cancelling, and back to the default.
      await openPersonAccess(page, 'Marcus Cashier');
      await expect(access.locator('.access-row__level').getByText('Employee default')).toBeVisible(); // Daily operations, and Pin announcements (Messages, 25 Dec 2026).
      // Two areas, and automatic clock in and out (owner, 31 Dec 2026).
      await expect(access.getByRole('switch', { name: /^Automatic clock in and out/u })).toBeVisible();
      await expect(access.getByRole('switch')).toHaveCount(3);
      await expect(access.getByText('Managers only')).toHaveCount(6);
      await access.getByRole('button', { name: 'Choose what they can do in Daily operations' }).click();
      await expect(access.getByRole('checkbox')).toHaveCount(4);
      await access.getByRole('checkbox', { name: 'Cancel' }).uncheck(); await access.getByRole('button', { name: 'Save changes' }).click();
      await expect(access.locator('.access-row__level').getByText('3 of 4')).toBeVisible(); await expect(access.getByRole('status')).toContainText('access is updated');
      await page.screenshot({ path: info.outputPath(`employee-${width}.png`), fullPage: true });
      const actions = async () => (await inspect.query("SELECT actions FROM bm.permission_grants WHERE membership_id=$1 AND feature='operations' AND revoked_at IS NULL", [cashier.membershipId])).rows[0]?.actions.toSorted();
      expect(await actions()).toEqual(['create', 'edit', 'view']);
      await access.getByRole('button', { name: 'Back to default' }).click(); await access.getByRole('button', { name: 'Save changes' }).click();
      await expect(access.locator('.access-row__level').getByText('Employee default')).toBeVisible(); await expect(access.getByRole('status')).toContainText('access is updated');
      expect(await actions()).toEqual(['cancel', 'create', 'edit', 'view']);
      expect(await fits()).toBe(true);
    } finally { await context.close(); await pool.end(); await inspect.end(); }
  });
}
