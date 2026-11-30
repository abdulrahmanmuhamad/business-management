import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// Post-#240 audit CP23: My Schedule left open from Sunday night into Monday moves on to the new week when the person
// comes back to it and presses Today, while a week picked with the arrows stays picked.
test('Today shows the new week when My Schedule stays open across Sunday into Monday', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic live week'), location = target.locations[0] ?? '';
  await inspectionPool().query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  const employee = await createTenantActor(pool, target, 'employee', [location], 'live-week');
  const context = await actorContext(browser, employee, 'UTC');
  const page = await context.newPage();
  try {
    // Sunday 6 Dec 2026, 11:58 PM in New York (the schedule's timezone).
    await page.clock.install({ time: new Date('2026-12-07T04:58:00Z') });
    await page.goto('/schedule');
    const label = page.locator('.employee-calendar-toolbar strong');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(label).toContainText('Nov 30 – Dec 6');
    // A week picked with the arrows stays picked across midnight.
    await page.getByRole('button', { name: 'Previous week' }).click();
    await expect(label).toContainText('Nov 23 – Nov 29');
    await page.clock.fastForward('07:00');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(label).toContainText('Nov 23 – Nov 29');
    // Today follows the clock: Monday 7 December.
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    await expect(label).toContainText('Dec 7 – Dec 13');
  } finally { await context.close(); }
});
