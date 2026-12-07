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
    // 11:58 PM on the Sunday that ends this week in New York (the schedule's timezone). It used to be a fixed Sunday
    // (6 Dec 2026), which stopped matching the server's own week once that day had passed.
    const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
    const parts = Object.fromEntries(ny.formatToParts(new Date()).map((p) => [p.type, p.value]));
    const todayNy = new Date(`${parts.year}-${parts.month}-${parts.day}T12:00:00Z`);
    const sundayDate = new Date(todayNy); sundayDate.setUTCDate(sundayDate.getUTCDate() + ((7 - todayNy.getUTCDay()) % 7));
    const offset = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' }).formatToParts(sundayDate).find((p) => p.type === 'timeZoneName')?.value.replace('GMT', '') || '-05:00';
    const sunday = new Date(`${sundayDate.toISOString().slice(0, 10)}T23:58:00${offset}`);
    const day = (n: number) => { const d = new Date(sundayDate); d.setUTCDate(d.getUTCDate() + n); return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); };
    await page.clock.install({ time: sunday });
    await page.goto('/schedule');
    const label = page.locator('.employee-calendar-toolbar strong');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(label).toContainText(`${day(-6)} – ${day(0)}`);
    // A week picked with the arrows stays picked across midnight.
    await page.getByRole('button', { name: 'Previous week' }).click();
    await expect(label).toContainText(`${day(-13)} – ${day(-7)}`);
    await page.clock.fastForward('07:00');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(label).toContainText(`${day(-13)} – ${day(-7)}`);
    // Today follows the clock: the Monday after.
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    await expect(label).toContainText(`${day(1)} – ${day(7)}`);
  } finally { await context.close(); }
});
