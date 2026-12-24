import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';
import { openPersonAccess } from './owner-access-helpers';

// Owner, 24 Dec 2026: a partner can have only some of the stores, and can open new ones that the owner always sees.
for (const width of [1280, 390]) {
  test(`A partner with only some stores at ${width}px: choose, review, see only those, open one`, async ({ browser }, info) => {
    test.setTimeout(180_000);
    const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Partner stores [full managers]');
    const karim = await createTenantActor(pool, target, 'employee', [target.locations[0]], 'Karim');
    await createTenantActor(pool, target, 'manager', [target.locations[0]], 'Near');
    await createTenantActor(pool, target, 'manager', [target.locations[2]], 'Far');
    const context = await actorContext(browser, target.owner), page = await context.newPage();
    const fits = (on = page) => on.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
    try {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/administration?location=${target.locations[0]}&view=people`);
      // An employee becomes a partner: choosing Partner asks for the stores first.
      const access = await openPersonAccess(page, 'Karim');
      await access.getByRole('button', { name: 'Role & stores' }).click();
      const panel = page.getByRole('dialog', { name: 'Role & stores' });
      await panel.getByLabel('Business role').selectOption('partner');
      await panel.getByRole('button', { name: 'Review membership change' }).click();
      const chooser = access.getByRole('region', { name: 'Partner\'s stores' });
      await expect(chooser.getByRole('radio', { name: /Only these stores/u })).toBeChecked();
      await chooser.getByRole('checkbox', { name: /location B/u }).check();
      await page.screenshot({ path: info.outputPath(`choose-${width}.png`), fullPage: true });
      await chooser.getByRole('button', { name: 'Review' }).click();
      await expect(chooser.getByRole('listitem')).toHaveCount(2);
      await page.screenshot({ path: info.outputPath(`review-${width}.png`), fullPage: true });
      expect(await fits()).toBe(true);
      await chooser.getByRole('button', { name: 'Save 2 stores' }).click();
      await expect(access.getByText('Sees 2 of 3 stores')).toBeVisible();
      await expect(access.getByText('can use 8 of 8 areas')).toBeVisible();
      await access.getByRole('group', { name: 'Store' }).getByRole('button').nth(1).click();
      await access.getByRole('switch', { name: 'Pay & payroll' }).click(); await access.getByRole('button', { name: 'Save changes' }).click();
      await expect(access.getByRole('status').filter({ hasText: 'access is updated' })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`areas-${width}.png`), fullPage: true });
      expect(await fits()).toBe(true);
      const partners = page.getByRole('region', { name: 'People' }).getByRole('group', { name: 'Owner and partners' });
      if (width < 700) await page.getByRole('button', { name: 'Back to people' }).click();
      await expect(partners.getByRole('button').filter({ hasText: 'Karim' })).toContainText('Partner · 2 stores');

      // What he sees.
      const his = await actorContext(browser, karim), mine = await his.newPage(); await mine.setViewportSize({ width, height: 900 });
      await mine.goto('/'); await expect(mine.locator('main')).toContainText('location A'); await expect(mine.getByText('Partner workspace').first()).toBeVisible(); expect(await mine.content()).not.toContain('location C');
      expect(await fits(mine)).toBe(true); await mine.screenshot({ path: info.outputPath(`his-home-${width}.png`), fullPage: true });
      await mine.goto(`/administration?location=${target.locations[0]}&view=people`);
      const people = mine.getByRole('region', { name: 'People' });
      await expect(people.getByRole('button').filter({ hasText: 'Near' })).toBeVisible(); await expect(people.getByRole('button').filter({ hasText: 'Far' })).toHaveCount(0);
      const near = await openPersonAccess(mine, 'Near'); await expect(near.getByRole('switch', { name: 'Cash & transfers' })).toBeEnabled();
      const self = await openPersonAccess(mine, 'Karim'); await expect(self.getByText('Only the owner can change it.')).toBeVisible();
      await expect(self.getByRole('button', { name: /Change stores|Role & stores/u })).toHaveCount(0);
      await mine.screenshot({ path: info.outputPath(`his-people-${width}.png`), fullPage: true });
      // Another store's address leads nowhere.
      await mine.goto(`/administration?location=${target.locations[2]}&view=people`); expect(await mine.content()).not.toContain('location C');

      // He opens a store; it is his, and the owner sees it.
      await mine.goto(`/administration?location=${target.locations[0]}&view=locations`);
      await mine.getByRole('button', { name: 'Create location' }).click();
      const form = mine.locator('#create-location');
      await expect(form).toContainText('The owner sees it right away');
      await form.getByLabel('Legal entity').selectOption({ index: 1 }); await form.getByLabel('Location name').fill('Karim New Store');
      await mine.screenshot({ path: info.outputPath(`his-new-store-${width}.png`), fullPage: true });
      await form.getByRole('button', { name: 'Create And Open Location' }).click();
      await expect(mine).toHaveURL(url => url.pathname === '/administration' && !target.locations.some(id => url.search.includes(id)));
      await expect(mine.locator('main')).toContainText('Karim New Store');
      await page.goto(`/administration?location=${target.locations[0]}&view=locations`);
      await expect(page.getByRole('table')).toContainText('Karim New Store');
      await page.goto(`/administration?location=${target.locations[0]}&view=people`);
      await expect((await openPersonAccess(page, 'Karim')).getByText('Sees 3 of 4 stores')).toBeVisible();

      // An invitation with stores.
      await page.getByRole('button', { name: '+ Invite someone' }).click();
      const invite = page.locator('#invitations');
      await invite.getByLabel('Exact recipient email').fill(`new-${Date.now()}-${width}@example.invalid`); await invite.getByLabel('Intended tenant role').selectOption('partner');
      await invite.getByRole('button', { name: 'Continue' }).click();
      await invite.getByRole('radio', { name: /Only these stores/u }).check(); await invite.getByRole('button', { name: 'Continue' }).click();
      await expect(invite.getByRole('status').filter({ hasText: 'Pick at least one store.' })).toBeVisible();
      await invite.getByRole('checkbox', { name: /location B/u }).check();
      await page.screenshot({ path: info.outputPath(`invite-${width}.png`), fullPage: true }); expect(await fits()).toBe(true);
      await invite.getByRole('button', { name: 'Continue' }).click(); await expect(invite.getByText(/Partner with only .*location B/u)).toBeVisible();
      await invite.getByRole('button', { name: 'Create Invitation' }).click();
      await expect(invite.getByLabel('Private invitation link — copy now')).toBeVisible();
      const saved = await inspect.query<{ location_id: string }>("SELECT s.location_id FROM bm.partner_invite_stores s WHERE s.tenant_id=$1", [target.tenantId]);
      expect(saved.rows.map(row => row.location_id)).toEqual([target.locations[1]]);
      await his.close();
    } finally { await context.close(); await Promise.all([pool.end(), inspect.end()]); }
  });
}
