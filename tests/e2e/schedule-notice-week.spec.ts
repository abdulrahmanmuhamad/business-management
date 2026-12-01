import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createDatabasePool, createScheduleVersion, delegatePermission, listPersonalNotifications, personalNotification, processOneNotificationEvent, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// Post-#240 audit CP28 (migration 225): publishing next week's schedule sends a notice that opens next week, for the
// employee (My Schedule) and for a manager on the schedule (My workspace).
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const label = (date: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${date}T12:00:00Z`));

test('A schedule notice opens the week that was published', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Synthetic notice week'), location = target.locations[0] ?? '';
  await inspect.query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  const employee = await createTenantActor(pool, target, 'employee', [location], 'notice-week');
  const manager = await createTenantActor(pool, target, 'manager', [location], 'notice-week-manager');
  // A working manager who may view the store's schedule gets the notice (notification_visible) and is on the schedule.
  await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: manager.membershipId ?? '', idempotencyKey: randomUUID(),
    grant: { locationId: location, feature: 'schedules', actions: ['view'], fields: ['schedule'], canDelegate: false } });
  const today = new Date(), offset = (today.getUTCDay() + 6) % 7;
  const monday = iso(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - offset + 14)), day = iso(Date.parse(`${monday}T00:00:00Z`) + 2 * 86400000);
  const shift = (employeeLocationId: string) => ({ employeeLocationId, localDate: day, localStartAt: `${day}T08:00:00`, localEndAt: `${day}T16:00:00`,
    resolvedStartAt: `${day}T08:00:00Z`, resolvedEndAt: `${day}T16:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false });
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Week after next', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [shift(employee.employeeLocationIds[0] ?? ''), shift(manager.employeeLocationIds[0] ?? '')] } as never);
  const worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
  for (let n = 0; n < 500; n += 1) if ((await processOneNotificationEvent(worker)).status === 'idle') break;
  const href = async (sessionId: string) => {
    for (let tries = 0; tries < 10; tries += 1) {
      for (let n = 0; n < 500; n += 1) if ((await processOneNotificationEvent(worker)).status === 'idle') break;
      const items = (await listPersonalNotifications(pool, { sessionId })).items;
      const item = items.find(n => n.kind === 'schedule_change');
      if (item !== undefined) return (await personalNotification(pool, { sessionId, id: item.id })).href;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error('schedule notice not delivered');
  };
  try {
    for (const [actor, expected] of [[employee, `/schedule?location=${location}&date=${monday}`], [manager, `/workspace?view=schedule&location=${location}&date=${monday}`]] as const) {
      const destination = await href(actor.sessionId);
      expect(destination).toBe(expected);
      const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
      await page.goto(destination);
      await expect(page.locator('.employee-calendar-toolbar strong')).toContainText(`${label(monday)} – `);
      await context.close();
    }
    // Post-#252 audit CP29: an impossible date in the address opens this week instead of failing the page.
    const context = await actorContext(browser, manager, 'UTC'), page = await context.newPage();
    for (const bad of ['2026-13-01', '2026-02-30', '2025-02-29', '2026-12-99']) {
      const response = await page.goto(`/workspace?view=schedule&location=${location}&date=${bad}`);
      expect(response?.status(), bad).toBe(200);
      await expect(page.getByRole('heading', { name: 'My workspace' })).toBeVisible();
      await expect(page.locator('.employee-calendar-toolbar strong')).toBeVisible();
    }
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end(), worker.end()]); }
});
