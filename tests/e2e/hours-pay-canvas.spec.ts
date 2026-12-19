import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, createTimeLog, publishScheduleVersion, submitOwnUnscheduledWork } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool, withInspectionTenant } from './bm013-http-helpers';

// Owner, 19 Dec 2026: Hours and Pay redesign, exactly like the approved canvas. A request over time that is already
// clocked approves only its new part; the day panel changes clock times to before the shift; nothing side-scrolls.
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('Hours canvas: Requests approves only the new part, the day panel moves a start before the shift, Pay day and phone fit', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Hours canvas'), location = target.locations[0] ?? '';
  const worker = await createTenantActor(pool, target, 'employee', [location], 'Night');
  const day = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10), next = new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const el = worker.employeeLocationIds[0] ?? '';
  // Asked for the whole night (19:00–07:00) before the shift's clock time (19:00–03:00) was saved.
  await submitOwnUnscheduledWork(pool, { sessionId: worker.sessionId, employeeLocationId: el, startsAt: `${day}T19:00:00Z`, endsAt: `${next}T07:00:00Z`, breaks: [], reason: 'stayed for the delivery', idempotencyKey: randomUUID() });
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Night', idempotencyKey: randomUUID() });
  const published = await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: el, localDate: day, localStartAt: `${day}T19:00:00`, localEndAt: `${next}T03:00:00`, resolvedStartAt: `${day}T19:00:00Z`, resolvedEndAt: `${next}T03:00:00Z`,
      startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }] } as never) as unknown as { assignments?: { id: string }[] };
  const inspector = inspectionPool();
  try {
    const shift = published.assignments?.[0]?.id ?? (await withInspectionTenant(inspector, target.tenantId, (client) => client.query<{ id: string }>('SELECT id FROM bm.shift_assignments WHERE tenant_id=$1 AND employee_location_assignment_id=$2', [target.tenantId, el]))).rows[0]?.id ?? '';
    const log = await createTimeLog(pool, { sessionId: target.owner.sessionId, locationId: location, employeeLocationId: el, shiftAssignmentId: shift, startsAt: `${day}T19:00:00Z`, endsAt: `${next}T03:00:00Z`, breaks: [], idempotencyKey: randomUUID() });

    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/workforce?location=${location}&date=${day}`);
    const views = page.getByRole('navigation', { name: 'Hours views' });
    await expect(views.getByRole('button', { name: 'Requests · 1', exact: true })).toBeVisible();
    await views.getByRole('button', { name: 'Requests · 1', exact: true }).click();
    const card = page.getByRole('article', { name: 'Night employee: extra time' });
    await expect(card).toContainText('Asked 12h · 8h already clocked · 4h is new');
    await expect(card).toContainText('stayed for the delivery');
    await page.screenshot({ path: info.outputPath('hours-requests.png'), fullPage: true });
    await card.getByRole('button', { name: 'Approve 4h', exact: true }).click();
    await expect(page.getByText('Approved 4h for Night employee.')).toBeVisible();
    const decided = page.getByRole('region', { name: 'Decided' });
    await expect(decided).toContainText('Approved');
    await expect(decided).toContainText('You');
    const saved = await withInspectionTenant(inspector, target.tenantId, (client) => client.query<{ state: string; starts_at: Date; ends_at: Date }>(
      'SELECT state, starts_at, ends_at FROM bm.unscheduled_work_revisions WHERE tenant_id=$1 ORDER BY version DESC LIMIT 1', [target.tenantId]));
    expect(saved.rows[0]?.state).toBe('approved');
    expect(saved.rows[0]?.starts_at.toISOString()).toBe(`${next}T03:00:00.000Z`);
    expect(saved.rows[0]?.ends_at.toISOString()).toBe(`${next}T07:00:00.000Z`);

    // Week: the day cell opens the day panel; the owner moves the start one hour before the shift.
    await views.getByRole('button', { name: 'Week', exact: true }).click();
    const label = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(`${day}T12:00:00Z`));
    const row = page.locator('.hours-table tbody tr').filter({ hasText: 'Night employee' });
    await row.getByRole('button', { name: new RegExp(`^${label}: `, 'u') }).click();
    const panel = page.getByRole('dialog', { name: `Night employee · ${label}` });
    await expect(panel.getByText('Paid now')).toBeVisible();
    await page.screenshot({ path: info.outputPath('hours-day.png') });
    const change = panel.getByRole('region', { name: 'Change clock times' }).first();
    await change.getByLabel('Start').fill(`${day}T18:00`);
    await change.getByLabel('Why').fill('Came in early for the delivery');
    await change.getByRole('button', { name: 'Save new times' }).click();
    await expect(page.getByText('New times saved.')).toBeVisible();
    const moved = await withInspectionTenant(inspector, target.tenantId, (client) => client.query<{ starts_at: Date }>(
      'SELECT starts_at FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2 ORDER BY version DESC LIMIT 1', [target.tenantId, log.id]));
    expect(moved.rows[0]?.starts_at.toISOString()).toBe(`${day}T18:00:00.000Z`);

    // Pay day and Setup, then the phone: cards and no side scroll.
    await page.goto(`/pay?location=${location}`);
    const pay = page.getByRole('navigation', { name: 'Pay sections' });
    await expect(pay.getByRole('button', { name: 'Pay day', exact: true })).toBeVisible();
    await expect(page.getByLabel('Pay totals')).toContainText('Still due');
    await pay.getByRole('button', { name: 'Setup', exact: true }).click();
    await expect(page.getByRole('region', { name: 'Rates' })).toContainText('Night employee');
    await page.screenshot({ path: info.outputPath('pay-setup.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await pay.getByRole('button', { name: 'Pay day', exact: true }).click();
    expect(await noSideScroll(page)).toBe(true);
    await page.goto(`/workforce?location=${location}&date=${day}`);
    await expect(page.locator('.hours-table tbody tr').filter({ hasText: 'Night employee' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('hours-phone.png'), fullPage: true });
    expect(await noSideScroll(page)).toBe(true);
    await owner.close();
  } finally { await Promise.all([inspector.end(), pool.end()]); }
});
