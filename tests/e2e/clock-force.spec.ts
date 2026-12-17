import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { closeForgottenClocks, createDatabasePool, createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';

// Owner, 16 Nov 2026: a manager or owner closes a clock; the system closes a forgotten one an hour after the shift.
async function shiftsFor(pool: ReturnType<typeof runtimePool>, target: HttpTenant, locationId: string, plan: Array<{ actor: HttpActor; startOffsetMs: number; hours: number }>) {
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Clock shift', idempotencyKey: randomUUID() });
  const now = Math.floor(Date.now() / 60_000) * 60_000;
  const spans = plan.map((item) => ({ start: new Date(now + item.startOffsetMs).toISOString(), end: new Date(now + item.startOffsetMs + item.hours * 3600_000).toISOString() }));
  const at = (index: number) => spans[index] ?? { start: '', end: '' };
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: plan.map((item, index) => ({ employeeLocationId: item.actor.employeeLocationIds[0] ?? '', localDate: at(index).start.slice(0, 10), localStartAt: at(index).start.slice(0, 19), localEndAt: at(index).end.slice(0, 19),
      resolvedStartAt: at(index).start, resolvedEndAt: at(index).end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false })),
    idempotencyKey: randomUUID() } as never);
  return spans;
}
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('Clock: an owner force-clocks someone out; a forgotten clock is closed by the system and the person can ask for more time', async ({ browser }, info) => {
  const pool = runtimePool(), inspect = inspectionPool(), worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
  const target = await createHttpTenant(pool, 'Clock force'), location = target.locations[0];
  const live = await createTenantActor(pool, target, 'employee', [location], 'Live');
  const forgot = await createTenantActor(pool, target, 'employee', [location], 'Forgot');
  const [, old] = await shiftsFor(pool, target, location, [{ actor: live, startOffsetMs: -20 * 60_000, hours: 4 }, { actor: forgot, startOffsetMs: -5 * 3600_000, hours: 2 }]) as [unknown, { start: string; end: string }];
  try {
    const employee = await actorContext(browser, live, 'UTC'), page = await employee.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/?location=${location}`);
    await page.getByRole('region', { name: 'Clock reminder' }).getByRole('button', { name: 'Clock in now' }).click();
    await page.goto(`/workforce?location=${location}`);
    await expect(page.getByRole('button', { name: 'Clock out' })).toBeVisible();

    const ownerContext = await actorContext(browser, target.owner, 'UTC'), owner = await ownerContext.newPage();
    await owner.setViewportSize({ width: 390, height: 900 });
    await owner.goto(`/workforce?location=${location}`);
    const now = owner.getByRole('region', { name: 'Clocked in now' });
    await expect(now).toContainText('Live employee');
    await now.getByRole('button', { name: 'Force clock out' }).click();
    const dialog = owner.getByRole('dialog');
    await expect(dialog.getByText('no later than the end of the shift')).toBeVisible();
    await owner.screenshot({ path: info.outputPath('force-clock.png') });
    expect(await noSideScroll(owner)).toBe(true);
    await dialog.getByRole('button', { name: 'Clock out' }).click();
    await expect(owner.getByText('Live employee was clocked out.')).toBeVisible();
    await expect(owner.getByRole('region', { name: 'Clocked in now' })).toHaveCount(0);

    // A clock left open since a shift that ended three hours ago is closed by the worker at the planned end.
    await inspect.query(`INSERT INTO bm.work_clocks (tenant_id,id,location_id,membership_id,employee_location_assignment_id,kind,source_id,source_starts_at,source_ends_at,started_at)
      SELECT a.tenant_id, gen_random_uuid(), a.location_id, $2, a.employee_location_assignment_id, 'shift', a.id, a.resolved_start_at, a.resolved_end_at, a.resolved_start_at
        FROM bm.shift_assignments a WHERE a.employee_location_assignment_id=$1 AND a.resolved_end_at=$3`, [forgot.employeeLocationIds[0], forgot.membershipId, old.end]);
    expect(await closeForgottenClocks(worker)).toBeGreaterThanOrEqual(1);
    const stuck = await actorContext(browser, forgot, 'UTC'), second = await stuck.newPage();
    await second.setViewportSize({ width: 390, height: 844 });
    await second.goto(`/workforce?location=${location}`);
    // The shift began five hours ago: early on a Monday (UTC) that is last week, so open that week.
    const monday = (ms: number) => { const d = new Date(ms); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.getTime(); };
    if (monday(Date.parse(old.start)) < monday(Date.now())) await second.locator('.my-week').getByRole('button', { name: 'Previous week' }).click();
    await expect(second.locator('.my-week').getByText('Auto clocked out')).toBeVisible();
    await second.screenshot({ path: info.outputPath('auto-clocked-out.png'), fullPage: true });
    await second.getByRole('button', { name: 'Fix my time' }).click();
    const ask = second.getByRole('dialog');
    await expect(ask.getByRole('heading', { name: 'Fix my time' })).toBeVisible();
    expect(await noSideScroll(second)).toBe(true);
    // The whole planned time is already recorded: nothing to send (owner, 17 Dec 2026).
    const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
    await expect(ask.locator('input[name=start_time]')).toHaveValue(hhmm(Date.parse(old.start)));
    await expect(ask.locator('input[name=end_time]')).toHaveValue(hhmm(Date.parse(old.end)));
    await expect(ask.getByText('There is nothing to send.')).toBeVisible();
    await expect(ask.getByRole('button', { name: 'Send for review' })).toBeDisabled();
    // One hour past the end: only that hour is asked for.
    await ask.locator('input[name=end_time]').fill(hhmm(Date.parse(old.end) + 3600_000));
    await ask.locator('textarea[name=reason]').fill('Stayed after the shift');
    await second.screenshot({ path: info.outputPath('fix-my-time.png'), fullPage: true });
    await ask.getByRole('button', { name: 'Send 1h for review', exact: true }).click();
    await expect(second.getByRole('dialog')).toHaveCount(0);
    await expect(second.locator('.my-week').getByText(/Time fix waiting · 3h if approved/u)).toBeVisible();
    await expect(second.locator('.my-week').getByText('Asked, waiting', { exact: true })).toBeVisible();
    await expect(second.getByRole('button', { name: 'Fix my time' })).toHaveCount(0);
    // The server refuses time already on the clock record (migration 268).
    const refused = await second.request.post('/api/v1/me/unscheduled-work', { headers: mutationHeaders(),
      data: { employee_location_id: forgot.employeeLocationIds[0], starts_at: old.start, ends_at: old.end, breaks: [], reason: 'Whole shift again' } });
    expect(refused.status()).toBe(409);
    expect((await refused.json() as { message: string }).message).toContain('already recorded');
    await second.screenshot({ path: info.outputPath('extra-time-asked.png'), fullPage: true });
    await Promise.all([employee.close(), ownerContext.close(), stuck.close()]);
  } finally { await Promise.all([pool.end(), inspect.end(), worker.end()]); }
});
