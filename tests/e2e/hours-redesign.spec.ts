import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';

// Owner, 14 Nov 2026: Hours redesign. Team week for owners and managers, My hours clock, clock reminders on My day.
async function shiftFrom(pool: ReturnType<typeof runtimePool>, target: HttpTenant, locationId: string, actor: HttpActor, startOffsetMs: number, hours: number) {
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Hours shift', idempotencyKey: randomUUID() });
  const now = Math.floor(Date.now() / 60_000) * 60_000, start = new Date(now + startOffsetMs).toISOString(), end = new Date(now + startOffsetMs + hours * 3600_000).toISOString();
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: [{ employeeLocationId: actor.employeeLocationIds[0] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
      resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }],
    idempotencyKey: randomUUID() } as never);
}
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('Hours redesign: the late reminder clocks an employee in, the owner sees the team week and changes the settings', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Hours redesign'), location = target.locations[0];
  const worker = await createTenantActor(pool, target, 'employee', [location], 'Hours');
  await shiftFrom(pool, target, location, worker, -20 * 60_000, 4);
  try {
    const employee = await actorContext(browser, worker, 'UTC'), page = await employee.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/?location=${location}`);
    const card = page.getByRole('region', { name: 'Clock reminder' });
    await expect(card.getByText(/Your shift started at/u)).toBeVisible();
    await expect(card.getByText(/min late/u)).toBeVisible();
    await card.getByRole('button', { name: 'Clock in now' }).click();
    await expect(card.getByText(/On shift until/u)).toBeVisible();
    await page.screenshot({ path: info.outputPath('home-reminder.png'), fullPage: true });
    expect(await noSideScroll(page)).toBe(true);

    await page.goto(`/workforce?location=${location}`);
    await expect(page.getByRole('button', { name: 'Clock out' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'This week' })).toBeVisible();
    await expect(page.locator('.my-week').getByText('On shift')).toBeVisible();
    await page.screenshot({ path: info.outputPath('my-hours.png'), fullPage: true });
    await page.getByRole('button', { name: 'Ask for extra time' }).click();
    await expect(page.getByRole('dialog').getByRole('heading', { name: 'Fix my time' })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();
    expect(await noSideScroll(page)).toBe(true);

    const ownerContext = await actorContext(browser, target.owner, 'UTC'), owner = await ownerContext.newPage();
    await owner.setViewportSize({ width: 1440, height: 900 });
    await owner.goto(`/workforce?location=${location}`);
    await expect(owner.getByRole('heading', { name: 'Hours', level: 1 })).toBeVisible();
    await expect(owner.getByRole('region', { name: 'Clocked in now' })).toContainText('Hours employee');
    const row = owner.locator('.hours-table tbody tr').filter({ hasText: 'Hours employee' });
    await expect(row).toContainText('4h');
    await owner.screenshot({ path: info.outputPath('team-hours.png'), fullPage: true });
    await row.getByRole('button', { name: /Hours employee/u }).click();
    await owner.screenshot({ path: info.outputPath('team-person.png') });
    await expect(owner.getByRole('dialog').getByText('On shift')).toBeVisible();
    await owner.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

    await owner.getByRole('navigation', { name: 'Hours views' }).getByRole('button', { name: 'Setup', exact: true }).click();
    const settings = owner.getByRole('region', { name: 'Clock rules' });
    await settings.getByLabel('Counts as on time within (minutes)').fill('7');
    await settings.getByRole('button', { name: 'Save rules' }).click();
    await owner.getByRole('navigation', { name: 'Hours views' }).getByRole('button', { name: 'Week', exact: true }).click();
    await expect(owner.getByText(/: 7 min/u)).toBeVisible();

    await owner.setViewportSize({ width: 390, height: 844 });
    await owner.screenshot({ path: info.outputPath('team-hours-phone.png'), fullPage: true });
    expect(await noSideScroll(owner)).toBe(true);
    await Promise.all([employee.close(), ownerContext.close()]);
  } finally { await pool.end(); }
});
