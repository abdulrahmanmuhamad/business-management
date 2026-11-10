import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { addTenantMembership, assignLocation } from '@bm/database';
import { actorContext, createHttpTenant, createSupportActor, createTenantActor, grantPermission, inspectionPool, runtimePool } from './bm013-http-helpers.js';

for (const role of ['employee', 'manager', 'owner', 'support'] as const) {
  test(`FE-01 authenticated ${role} visual shell at requested widths`, async ({ browser }, info) => {
    const pool = runtimePool(), inspect = inspectionPool(), fixture = await createHttpTenant(pool, `Synthetic FE01 ${role}`);
    const locationId = fixture.locations[0];
    const actor = role === 'owner' ? fixture.owner : role === 'support'
      ? await createSupportActor(pool, inspect, fixture, { label: 'Synthetic FE01 support', mode: 'READ_ONLY', recordTypes: ['locations', 'operations'], actions: ['view'], fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency', 'operations.*'] })
      : await createTenantActor(pool, fixture, role, [locationId], `Synthetic FE01 ${role}`);
    if (role === 'employee' || role === 'manager') await grantPermission(pool, fixture, actor, locationId, 'operations', ['view'], ['operations.*']);
    const context = await actorContext(browser, actor);
    try {
      const page = await context.newPage();
      for (const width of [390, 768, 1280, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        if (page.url() === 'about:blank') await page.goto(`/?location=${role === 'owner' ? 'all' : locationId}`);
        await expect(page.getByRole('heading', { name: role === 'manager' ? 'Your location, at a glance' : role === 'owner' ? 'The whole business. One clear view.' : /Welcome back|My day/u })).toBeVisible();
        if (role === 'employee') {
          await expect(page.getByText('Operational source details', { exact: true })).toHaveCount(0);
          await expect(page.getByRole('heading', { name: 'Your next steps', exact: true })).toBeVisible();
          await expect(page.getByRole('button', { name: 'Refresh tasks', exact: true })).toBeVisible();
        } else if (role === 'manager') {
          await expect(page.getByRole('button', { name: 'Refresh overview', exact: true })).toBeVisible();
          await expect(page.getByRole('heading', { name: /^Today.s checklist$/u })).toBeVisible();
        } else if (role === 'owner') {
          await expect(page.getByRole('button', { name: 'Refresh overview' })).toBeVisible();
          await expect(page.getByRole('heading', { name: 'Location comparison' })).toBeVisible();
        } else {
          await expect(page.getByRole('button', { name: 'Refresh dashboard' })).toBeVisible();
          await expect(page.locator('.dashboard-location, .module-message--error').first()).toBeVisible();
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`${role}-${width}.png`), fullPage: true });
        if (width <= 768) {
          const trigger = page.getByRole('button', { name: 'Open navigation menu' });
          await trigger.click();
          const dialog = page.getByRole('dialog', { name: 'Navigation menu' });
          await expect(dialog).toBeVisible();
          const close = dialog.getByRole('button', { name: 'Close navigation menu' });
          await expect(close).toBeFocused();
          expect(await page.locator('#main-content').evaluate(element => (element as HTMLElement).inert)).toBe(true);
          await page.keyboard.press('Shift+Tab');
          await expect(dialog.getByRole('link').last()).toBeFocused();
          await page.keyboard.press('Tab'); await expect(close).toBeFocused();
          await page.screenshot({ path: info.outputPath(`${role}-menu-${width}.png`), fullPage: true });
          await page.keyboard.press('Escape'); await expect(trigger).toBeFocused();
          await expect(dialog).toBeHidden();
          await expect.poll(() => page.locator('#main-content').evaluate(element => (element as HTMLElement).inert)).toBe(false);
          await trigger.click();
          await page.setViewportSize({ width: 1280, height: 900 });
          await expect(dialog).toBeHidden();
          await expect.poll(() => page.locator('#main-content').evaluate(element => (element as HTMLElement).inert)).toBe(false);
          await page.setViewportSize({ width, height: 900 });
        } else {
          const sidebar = page.locator('.sidebar');
          await expect(sidebar).toBeVisible();
          const footer = await page.locator('.sidebar__footer').boundingBox();
          const content = await page.locator('.sidebar__content').boundingBox();
          expect(footer && content && content.y + content.height <= footer.y + 1).toBe(true);
        }
        const account = page.getByRole('button', { name: /Account menu for/u });
        await account.click();
        await expect(page.locator('.account-menu__panel').getByRole('link', { name: 'Account security', exact: true })).toBeVisible();
        await page.keyboard.press('Escape'); await expect(account).toBeFocused();
        await expect(page.locator('.account-menu__panel')).toBeHidden();
      }
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(`/operations?location=${locationId}`);
      await expect(page.getByRole('heading', { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Safe Drops & Payouts', exact: true })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`${role}-operations.png`), fullPage: true });
    } finally { await context.close(); await pool.end(); await inspect.end(); }
  });
}

test('FE-01 role alone cannot add operational links; location grants do not accumulate', async ({ browser }) => {
  const pool = runtimePool(), fixture = await createHttpTenant(pool, 'Synthetic FE01 grants');
  const manager = await createTenantActor(pool, fixture, 'manager', fixture.locations.slice(0, 2), 'Synthetic FE01 limited');
  await grantPermission(pool, fixture, manager, fixture.locations[0], 'operations', ['view'], ['operations.*']);
  await grantPermission(pool, fixture, manager, fixture.locations[1], 'financial_reports', ['view'], ['reports.*']);
  const context = await actorContext(browser, manager);
  try {
    const page = await context.newPage(); await page.goto('/?location=all');
    const navigation = page.getByRole('navigation', { name: 'Primary navigation', exact: true });
    await expect(navigation.getByRole('link', { name: 'Operations', exact: true })).toBeVisible();
    await expect(navigation.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
    await expect(navigation.getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
    await page.goto(`/?location=${fixture.locations[1]}`);
    await expect(navigation.getByRole('link', { name: 'Operations', exact: true })).toHaveCount(0);
    await expect(navigation.getByRole('link', { name: 'Reports', exact: true })).toHaveCount(0);
    await expect(navigation.getByRole('link', { name: 'My workspace', exact: true })).toHaveAttribute('href', `/workspace?location=${fixture.locations[1]}`);
    await navigation.getByRole('link', { name: 'My workspace', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'My workspace', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'My entries', exact: true })).toHaveAttribute('href', '/my-entries');
    await page.goto(`/schedule?location=${fixture.locations[1]}`);
    await expect(page.getByText('Team schedule view is not authorized at this location.', { exact: true })).toBeVisible();
    await expect(page.locator('.team-calendar')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open my personal schedule →', exact: true })).toBeVisible();
  } finally { await context.close(); await pool.end(); }
});

test('FE-01 account switches only authorized businesses and discards old scope', async ({ browser }) => {
  const pool = runtimePool(), first = await createHttpTenant(pool, 'Synthetic FE01 first'), second = await createHttpTenant(pool, 'Synthetic FE01 second');
  const member = await addTenantMembership(pool, { tenantId: second.tenantId, actorUserId: second.owner.userId, subjectUserId: first.owner.userId, role: 'manager', idempotencyKey: randomUUID() });
  await assignLocation(pool, { tenantId: second.tenantId, actorUserId: second.owner.userId, membershipId: member, locationId: second.locations[0], role: 'manager', activeFrom: '2020-01-01', idempotencyKey: randomUUID() });
  const context = await actorContext(browser, first.owner);
  try {
    const page = await context.newPage(); await page.goto(`/?location=${first.locations[0]}`);
    await page.getByRole('button', { name: /Account menu for/u }).click();
    await expect(page.getByLabel('Business', { exact: true }).locator('option')).toHaveCount(2);
    await page.getByLabel('Business', { exact: true }).selectOption(second.tenantId);
    await page.getByRole('button', { name: 'Switch business', exact: true }).click();
    await expect(page.getByLabel('Location', { exact: true })).toHaveValue(second.locations[0]);
    await expect(page.locator('body')).not.toContainText('Synthetic FE01 first location');
    const me = await context.request.get('/api/v1/me'); expect(me.status()).toBe(200);
    expect((await me.json()).tenantId).toBe(second.tenantId);
  } finally { await context.close(); await pool.end(); }
});
