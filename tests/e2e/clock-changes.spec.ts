import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';
import { pressedAt } from '../support/own-clock';

// Owner, 23 Dec 2026: an earlier start needs approval, a discarded clock needs a reason, and the owner sees both.
const size = { width: 390, height: 844 };
test('An employee asks for an earlier start and discards a clock with a reason; the owner sees and decides', async ({ browser }, info) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Clock approvals'), location = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', [location], 'approval-worker');
  const start = Math.floor(Date.now() / 60_000) * 60_000 - 2 * 3600_000, iso = (ms: number) => new Date(ms).toISOString();
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Clock approvals', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: employee.employeeLocationIds[0] ?? '', localDate: iso(start).slice(0, 10), localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + 6 * 3600_000).slice(0, 19),
      resolvedStartAt: iso(start), resolvedEndAt: iso(start + 6 * 3600_000), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }] });
  const phone = await actorContext(browser, employee, 'UTC'), owner = await actorContext(browser, target.owner, 'UTC');
  try {
    const page = await phone.newPage(); await page.setViewportSize(size);
    await page.goto(`/workforce?location=${location}`);
    const clock = page.getByRole('region', { name: 'Clock in / Clock out' });

    // Discard: keeping the clock changes nothing; discarding needs a reason.
    await clock.getByRole('button', { name: 'Clock in', exact: true }).click();
    await clock.getByRole('button', { name: 'Discard this clock' }).click();
    const ask = page.getByRole('dialog', { name: 'Discard this clock?' });
    await expect(ask).toContainText('Managers and the owner can see that you discarded it, and why.');
    await ask.getByRole('button', { name: 'Keep my clock' }).click();
    await expect(clock.getByText(/On shift ·/u)).toBeVisible();
    await clock.getByRole('button', { name: 'Discard this clock' }).click();
    await ask.getByRole('button', { name: 'Discard it' }).click();
    await expect(ask.getByRole('alert')).toBeVisible();
    await ask.getByLabel('Why').fill('Clocked in by mistake');
    await page.screenshot({ path: info.outputPath('discard-phone.png') });
    await ask.getByRole('button', { name: 'Discard it' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Clock discarded.' })).toBeVisible();

    // Clocked in again, as if pressed an hour ago; an earlier start is a request.
    await clock.getByRole('button', { name: 'Clock in', exact: true }).click();
    await expect(clock.getByText(/You pressed Clock in at/u)).toBeVisible();
    const open = (await inspect.query<{ id: string }>("SELECT id FROM bm.work_clocks WHERE membership_id=$1 AND status='open'", [employee.membershipId])).rows[0]?.id ?? '';
    await pressedAt(inspect, open, iso(start + 3600_000));
    await page.reload();
    await clock.getByRole('button', { name: 'Change start time' }).click();
    await clock.getByLabel('I started at').fill(iso(start).slice(0, 16));
    await expect(clock.getByText('Asked, waiting')).toBeVisible();
    await clock.getByLabel('Why?').fill('Served customers first');
    await page.screenshot({ path: info.outputPath('change-start-phone.png'), fullPage: true });
    await clock.getByRole('button', { name: 'Send for approval' }).click();
    await expect(clock.getByText('Waiting for approval: 1h')).toBeVisible();
    // Asking twice is explained, not sent.
    await clock.getByRole('button', { name: 'Change start time' }).click();
    await clock.getByLabel('I started at').fill(iso(start - 600_000).slice(0, 16));
    await clock.getByLabel('Why?').fill('Again');
    await clock.getByRole('button', { name: 'Send for approval' }).click();
    await expect(clock.getByRole('alert')).toContainText('You already asked for an earlier start.');
    await clock.getByRole('button', { name: 'Cancel' }).click();
    await page.screenshot({ path: info.outputPath('waiting-phone.png'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // The owner: the request with the press, the discard with its reason, and the day's steps.
    const desk = await owner.newPage();
    await desk.goto(`/workforce?location=${location}`);
    await desk.getByRole('button', { name: /^Requests/u }).click();
    const card = desk.getByRole('article', { name: /extra time$/u });
    await expect(card).toContainText('Earlier start');
    await expect(card).toContainText('Pressed Clock in');
    const changes = desk.getByRole('region', { name: 'Clock changes' });
    await expect(changes).toContainText('discarded a clock');
    await expect(changes).toContainText('Clocked in by mistake');
    await desk.screenshot({ path: info.outputPath('requests-desktop.png'), fullPage: true });
    await desk.setViewportSize(size);
    await desk.screenshot({ path: info.outputPath('requests-phone.png'), fullPage: true });
    expect(await desk.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await card.getByRole('button', { name: 'Open the day' }).click();
    const steps = desk.getByRole('region', { name: 'Clock history' });
    await expect(steps).toContainText('Discarded the clock');
    await expect(steps.getByText('Pressed Clock in')).toHaveCount(2);
    await steps.scrollIntoViewIfNeeded();
    await desk.screenshot({ path: info.outputPath('day-phone.png') });
    await desk.getByRole('button', { name: 'Approve 1h' }).click();
    await expect(desk.getByRole('status').filter({ hasText: 'Approved 1h' })).toBeVisible();
  } finally {
    await Promise.all([phone.close(), owner.close()]);
    await Promise.all([pool.end(), inspect.end()]);
  }
});
