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
    // Sunday 11:58 PM in New York (the schedule's timezone) at the end of the CURRENT week, so the server's own "today" is
    // in the same week as the page's clock. A fixed date (6 Dec 2026) stopped working once real time passed that week.
    const zone = 'America/New_York';
    const parts = (ms: number) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
    const today = parts(Date.now()), weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const monday = new Date(Date.UTC(Number(today.year), Number(today.month) - 1, Number(today.day) - weekdays.indexOf(String(today.weekday))));
    const shifted = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000);
    const nextMonday = shifted(monday, 7), previous = shifted(monday, -7);
    // New York midnight of a calendar date: start from 05:00 UTC (EST) and step back by the New York hour it shows (EDT).
    const midnight = (date: Date) => { const guess = date.getTime() + 5 * 3_600_000; return guess - Number(parts(guess).hour) * 3_600_000; };
    const boundary = midnight(nextMonday);
    if (boundary - Date.now() < 5 * 60_000) test.skip(true, 'Within 5 minutes of the week boundary; the server would already be in the next week.');
    const day = (date: Date, offset: number) => shifted(date, offset).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const week = (start: Date) => `${day(start, 0)} – ${day(start, 6)}`;
    await page.clock.install({ time: new Date(boundary - 2 * 60_000) });
    await page.goto('/schedule');
    const label = page.locator('.employee-calendar-toolbar strong');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(label).toContainText(week(monday));
    // A week picked with the arrows stays picked across midnight.
    await page.getByRole('button', { name: 'Previous week' }).click();
    await expect(label).toContainText(week(previous));
    await page.clock.fastForward('07:00');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(label).toContainText(week(previous));
    // Today follows the clock: the new Monday.
    await page.getByRole('button', { name: 'Today', exact: true }).click();
    await expect(label).toContainText(week(nextMonday));
  } finally { await context.close(); }
});
