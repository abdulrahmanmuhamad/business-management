import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { countAutomaticShifts, createDatabasePool, createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, inspectionPool, runtimePool } from './bm013-http-helpers';
import { openPersonAccess } from './owner-access-helpers';

// Owner, 31 Dec 2026 (migration 291): people who work without the app, and hours counted from the schedule.
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
const monday = (ms: number) => { const d = new Date(ms); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.getTime(); };

for (const width of [1280, 390]) {
  test(`Virtual employees and automatic clock at ${width}px`, async ({ browser }, info) => {
    test.setTimeout(180_000);
    const pool = runtimePool(), inspect = inspectionPool(), worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
    const target = await createHttpTenant(pool, 'Virtual [full managers]'), location = target.locations[0];
    const manager = await createTenantActor(pool, target, 'manager', [location], 'Dana');
    await grantOperations(pool, target, manager, location);
    const omar = await createTenantActor(pool, target, 'employee', [location], 'Omar');
    const shot = async (page: Page, name: string) => { await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), fullPage: true }); expect(await fits(page), name).toBe(true); };
    try {
      const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.setViewportSize({ width, height: 900 });

      // Add: a name, a store and a rate. No email.
      await page.goto(`/administration?location=${location}&view=people`);
      await page.getByRole('button', { name: '+ Add virtual employee' }).click();
      const add = page.getByRole('dialog', { name: 'Add a virtual employee' });
      await expect(add.getByLabel(/email/iu)).toHaveCount(0);
      await add.getByLabel('First name').fill('George'); await add.getByLabel('Last name').fill('Miller');
      await add.getByLabel(/location A$/u).check(); await add.getByLabel(/^Hourly rate at .*location A$/u).fill('14');
      await shot(page, 'add');
      await add.getByRole('button', { name: 'Add virtual employee' }).click();
      await expect(page.getByRole('heading', { level: 2, name: 'George Miller' })).toBeVisible();
      await expect(page.getByText('Virtual Employee', { exact: true })).toBeVisible();
      await expect(page.getByText('Always on')).toBeVisible();
      await shot(page, 'person');

      // The manager's rights: off until the owner turns them on.
      await openPersonAccess(page, 'Dana manager');
      const rights = page.getByRole('region', { name: 'Virtual employees', exact: true });
      await expect(rights.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
      await rights.getByRole('switch').click();
      await rights.getByRole('checkbox', { name: /^Handle their shifts/u }).check();
      await rights.getByRole('button', { name: 'Save virtual employee access' }).click();
      await expect(rights.getByRole('status')).toHaveText('Saved.');
      await shot(page, 'rights');

      // The whole store, then one person.
      await page.goto(`/workforce?location=${location}`);
      await page.getByRole('navigation', { name: 'Hours views' }).getByRole('button', { name: 'Setup' }).click();
      const auto = page.getByRole('region', { name: 'Automatic clock in and out' });
      await expect(auto.getByText('Always on')).toBeVisible();
      await auto.getByRole('switch', { name: /for everyone/u }).click();
      await shot(page, 'everyone');
      await page.getByRole('dialog').getByRole('button', { name: 'Turn on for everyone' }).click();
      await expect(auto.getByRole('switch', { name: /for Omar/u })).toHaveAttribute('aria-checked', 'true');
      await auto.getByRole('switch', { name: /for Dana/u }).click();
      await expect(auto.getByRole('switch', { name: /for Dana/u })).toHaveAttribute('aria-checked', 'false');
      await shot(page, 'setup');

      // A published shift that ended: the worker counts it, for George and for Omar.
      const rel = (await inspect.query<{ id: string; member: string }>(`SELECT a.id, a.employee_membership_id AS member FROM bm.employee_location_assignments a JOIN bm.virtual_employees v ON v.tenant_id=a.tenant_id AND v.membership_id=a.employee_membership_id WHERE a.tenant_id=$1`, [target.tenantId])).rows[0];
      if (rel === undefined) throw new Error('No virtual employee was saved.');
      const client = await inspect.connect();
      try {
        await client.query('BEGIN'); await client.query("SET LOCAL bm.virtual_change='on'");
        await client.query("UPDATE bm.employee_location_assignments SET active_from='2020-01-01' WHERE id=$1", [rel.id]);
        await client.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1", [target.tenantId]);
        await client.query("UPDATE bm.auto_clock_changes SET changed_at=changed_at - interval '1 day' WHERE tenant_id=$1", [target.tenantId]);
        await client.query('COMMIT');
      } finally { client.release(); }
      const now = Math.floor(Date.now() / 60_000) * 60_000, start = new Date(now - 5 * 3600_000).toISOString(), end = new Date(now - 3600_000).toISOString();
      const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Counted', idempotencyKey: randomUUID() });
      await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
        assignments: [rel.id, omar.employeeLocationIds[0] ?? ''].map((employeeLocationId) => ({ employeeLocationId, localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19), resolvedStartAt: start, resolvedEndAt: end,
          startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false })) } as never);
      await countAutomaticShifts(worker);
      const lastWeek = monday(Date.parse(start)) < monday(Date.now());
      await page.goto(`/workforce?location=${location}`);
      if (lastWeek) await page.getByRole('button', { name: 'Previous week' }).click();
      const row = page.locator('.hours-table tr').filter({ hasText: 'George Miller' });
      await expect(row).toContainText('4h paid of 4h'); await expect(row).toContainText('Virtual');
      await shot(page, 'hours');
      await row.locator('.hp-day:not([disabled])').click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('radio', { name: 'Didn’t come' }).check();
      await shot(page, 'day');
      await dialog.getByRole('button', { name: 'Save this day' }).click();
      await expect(row).toContainText('0m paid of 4h');

      // Omar has no clock to press, and asks to change the day.
      const his = await actorContext(browser, omar, 'UTC'), second = await his.newPage();
      second.setDefaultTimeout(10_000);
      await second.setViewportSize({ width, height: 844 });
      await second.goto(`/workforce?location=${location}`);
      await expect(second.locator('.my-week')).toBeVisible();
      if (lastWeek) await second.locator('.my-week').getByRole('button', { name: 'Previous week' }).click();
      await second.getByRole('button', { name: 'Ask to change this day' }).click();
      await second.getByRole('dialog').getByRole('radio', { name: 'I didn’t work' }).check();
      await second.getByRole('dialog').getByLabel('What was different?').fill('I was sick');
      await shot(second, 'ask');
      await second.getByRole('dialog').getByRole('button', { name: 'Send' }).click();
      await expect(second.getByText('Change asked, waiting')).toBeVisible();
      await expect(second.getByRole('button', { name: /^Clock (in|out)/u })).toHaveCount(0);
      await shot(second, 'my-week');
      await page.goto(`/workforce?location=${location}&tab=requests`);
      const asked = page.getByRole('region', { name: 'Asked to change a day' });
      await expect(asked).toContainText('Omar employee'); await expect(asked).toContainText('Didn’t work');
      await shot(page, 'requests');
      await asked.getByRole('button', { name: /^(Approve|Change the day|Yes)/u }).first().click();
      await expect(asked).toHaveCount(0);

      // The manager enters a safe drop for George: both names stay on it.
      const hers = await actorContext(browser, manager, 'UTC'), third = await hers.newPage();
      third.setDefaultTimeout(10_000);
      await third.setViewportSize({ width, height: 844 });
      await third.goto(`/operations?location=${location}`);
      await third.getByRole('button', { name: 'Safe drop', exact: true }).click();
      const drop = third.getByRole('dialog');
      await drop.getByLabel('Whose shift is this for?').selectOption({ label: 'George Miller (Virtual)' });
      await drop.getByLabel('Amount').fill('120.00');
      await shot(third, 'drop');
      await drop.getByRole('button', { name: 'Save Safe Drop' }).click();
      await expect(third.getByText('For George Miller · entered by Dana manager').filter({ visible: true }).first()).toBeVisible();
      await shot(third, 'operations');

      // Deleting is the owner's: hours stay, the person leaves the list.
      await page.goto(`/administration?location=${location}&view=people`);
      await page.getByRole('group', { name: 'Virtual employees' }).getByRole('button').click();
      await page.getByRole('button', { name: 'Delete George Miller' }).click();
      await shot(page, 'delete');
      await page.getByRole('dialog').getByRole('button', { name: 'Delete George Miller' }).click();
      await expect(page.getByText('George Miller was deleted.')).toBeVisible();
      await expect(page.getByRole('group', { name: 'Virtual employees' })).toHaveCount(0);
      await Promise.all([context.close(), his.close(), hers.close()]);
    } finally { await Promise.all([pool.end(), inspect.end(), worker.end()]); }
  });
}
