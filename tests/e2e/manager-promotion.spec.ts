import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

// Owner, 17 Nov 2026: an employee made Manager on the Team page saw "failed to fetch" everywhere. Now they keep their
// store, every page loads, and on a shift they clock in and out from the top of the home page like an employee.
test('An employee promoted to Manager keeps the store, sees every page and clocks in on a shift', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Promotion [full managers]'), location = target.locations[0];
  const person = await createTenantActor(pool, target, 'employee', [location], 'Promoted');
  const owner = await actorContext(browser, target.owner), op = await owner.newPage();
  try {
    await op.goto(`/administration?location=${location}&view=people`);
    await op.getByRole('row').filter({ hasText: 'Promoted' }).getByRole('button', { name: 'Manage access' }).click();
    const panel = op.getByRole('dialog', { name: 'Manage access' });
    await panel.getByLabel('Business role').selectOption('manager');
    await panel.getByRole('button', { name: 'Review membership change' }).click();
    await panel.getByRole('button', { name: 'Save reviewed change' }).click();
    await expect(panel.getByText(/Promotion \[full managers\] location A · manager · active/u)).toBeVisible();

    const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(now - 10 * 60_000).toISOString(), end = new Date(now + 4 * 3600_000).toISOString();
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Manager shift', idempotencyKey: randomUUID() });
    await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
      assignments: [{ employeeLocationId: person.employeeLocationIds[0] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
        resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }] } as never);

    const manager = await actorContext(browser, person), page = await manager.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    const failures: string[] = [];
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      // A published schedule without builder details answers 404 by design; anything else is a failure.
      if (path.startsWith('/api/') && response.status() >= 400 && !/\/schedules\/[0-9a-f-]+$/u.test(path)) failures.push(`${response.status()} ${path}`);
    });
    for (const path of ['/', `/operations?location=${location}`, `/workforce?location=${location}`, '/cash', '/transfers', '/schedule', '/documents', `/administration?location=${location}&view=people`, '/reports', '/notifications']) {
      const response = await page.goto(path);
      expect(response?.status(), path).toBe(200);
      await page.waitForLoadState('networkidle');
    }
    expect(failures).toEqual([]);

    await page.goto(`/?location=${location}`);
    await page.getByRole('button', { name: 'Clock in now' }).click();
    await expect(page.getByText(/On shift until/u)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Clock out' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('manager-on-shift.png') });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await manager.close();
  } finally { await owner.close(); await pool.end(); }
});
