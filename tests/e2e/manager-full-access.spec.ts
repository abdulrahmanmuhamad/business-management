import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

// Owner, 17 Nov 2026: a manager has everything the owner has at their store, unless the owner switches it off;
// the switches stay put; a manager can move people between Employee and Manager.
async function promote(page: Page, location: string, name: string) {
  await page.goto(`/administration?location=${location}&view=people`);
  await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Manage access' }).click();
  const panel = page.getByRole('dialog', { name: 'Manage access' });
  await panel.getByLabel('Business role').selectOption('manager');
  await panel.getByRole('button', { name: 'Review membership change' }).click();
  await panel.getByRole('button', { name: 'Save reviewed change' }).click();
  await expect(panel.getByText(/· manager · active/u)).toBeVisible();
  return panel;
}

test('A promoted manager sees what the owner sees, the owner switches areas off and on, and the switch stays', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Full access [full managers]'), location = target.locations[0];
  const person = await createTenantActor(pool, target, 'employee', [location], 'Mohamed');
  const helper = await createTenantActor(pool, target, 'employee', [location], 'Helper');
  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  const managerContext = await actorContext(browser, person), manager = await managerContext.newPage();
  try {
    let panel = await promote(owner, location, 'Mohamed');
    const switches = panel.getByRole('region', { name: 'Manager access' });
    await expect(switches.getByRole('switch')).toHaveCount(8);
    // Owner, 18 Nov 2026: Invite people stays off until the owner turns it on.
    await expect(switches.getByRole('switch', { name: 'Invite people' })).not.toBeChecked();
    for (const name of ['Daily operations', 'Schedules & hours', 'Pay & payroll', 'Cash & transfers', 'Reports & profit', 'Team & access', 'Store settings']) {
      await expect(switches.getByRole('switch', { name })).toBeChecked();
    }

    const failures: string[] = [];
    manager.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith('/api/') && response.status() >= 400 && !/\/schedules\/[0-9a-f-]+$/u.test(path)) failures.push(`${response.status()} ${path}`);
    });
    for (const path of ['/', `/operations?location=${location}`, `/operations?location=${location}&module=lottery`, `/operations?location=${location}&module=fuel`,
      `/operations?location=${location}&module=pnc`, `/workforce?location=${location}`, '/schedule', `/pay?location=${location}`, '/cash', '/transfers', '/documents',
      `/settings?location=${location}`, `/administration?location=${location}&view=people`, '/reports', '/notifications', `/vendors?location=${location}`]) {
      expect((await manager.goto(path))?.status(), path).toBe(200);
      await manager.waitForLoadState('networkidle');
    }
    expect(failures).toEqual([]);
    await manager.goto('/transfers');
    await expect(manager.getByRole('button', { name: 'Who owes whom' })).toBeVisible();
    await manager.goto(`/settings?location=${location}`);
    await expect(manager.getByRole('heading', { name: 'Bank accounts' })).toBeVisible();

    const teamPay = () => manager.evaluate(async (place) => (await fetch(`/api/v1/locations/${place}/team-pay?limit=10`)).status, location);
    expect(await teamPay()).toBe(200);
    // The owner switches Pay & payroll off: it stays off after a reload, and the manager loses it.
    await switches.getByRole('switch', { name: 'Pay & payroll' }).click();
    await expect(switches.getByText('Pay & payroll is off for this manager')).toBeVisible();
    await owner.screenshot({ path: info.outputPath('manager-switches.png'), fullPage: true });
    await owner.reload();
    await owner.getByRole('row').filter({ hasText: 'Mohamed' }).getByRole('button', { name: 'Manage access' }).click();
    panel = owner.getByRole('dialog', { name: 'Manage access' });
    await expect(panel.getByRole('region', { name: 'Manager access' }).getByRole('switch', { name: 'Pay & payroll' })).not.toBeChecked();
    await expect(panel.getByRole('region', { name: 'Manager access' }).getByRole('switch', { name: 'Daily operations' })).toBeChecked();
    expect([403, 404]).toContain(await teamPay());
    await panel.getByRole('region', { name: 'Manager access' }).getByRole('switch', { name: 'Pay & payroll' }).click();
    await expect(panel.getByRole('region', { name: 'Manager access' }).getByText('Pay & payroll is on for this manager')).toBeVisible();

    // The manager makes another person a manager at their store.
    await manager.setViewportSize({ width: 390, height: 900 });
    const theirPanel = await promote(manager, location, 'Helper');
    await expect(theirPanel.getByText(/· manager · active/u)).toBeVisible();
    expect(await manager.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    void helper;
  } finally { await ownerContext.close(); await managerContext.close(); await pool.end(); }
});
