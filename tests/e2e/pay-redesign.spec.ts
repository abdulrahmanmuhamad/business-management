import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createOwnTimeLog, createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool, inspectionPool } from './bm013-http-helpers';

// Owner, 14 Nov 2026: Pay redesign. Usual pay schedule, rate from the person's pop-up, pay part with the required photo,
// the employee sees hours × rate and what is still due.
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, 'Z');
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('Pay redesign: set the usual schedule and a rate, pay part with a photo, the employee sees what is still due', async ({ browser }, info) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Pay redesign'), location = target.locations[0];
  await inspect.query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  const worker = await createTenantActor(pool, target, 'employee', [location], 'Pay');
  const start = Math.floor(Date.now() / 60_000) * 60_000 - 30 * 3600_000;
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Pay shift', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: worker.employeeLocationIds[0] ?? '', localDate: iso(start).slice(0, 10), localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + 8 * 3600_000).slice(0, 19),
      resolvedStartAt: iso(start), resolvedEndAt: iso(start + 8 * 3600_000), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }] } as never);
  const shift = (await inspect.query<{ id: string }>('SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1', [worker.employeeLocationIds[0]])).rows[0]?.id ?? '';
  await createOwnTimeLog(pool, { sessionId: worker.sessionId, employeeLocationId: worker.employeeLocationIds[0] ?? '', shiftAssignmentId: shift, startsAt: iso(start), endsAt: iso(start + 8 * 3600_000), breaks: [], idempotencyKey: randomUUID() });
  const payDay = String(((new Date().getUTCDay() + 6) % 7) + 1);
  try {
    const ownerContext = await actorContext(browser, target.owner, 'UTC'), owner = await ownerContext.newPage();
    await owner.setViewportSize({ width: 1440, height: 900 });
    await owner.goto(`/pay?location=${location}`);
    await expect(owner.getByRole('heading', { name: 'Pay', level: 1 })).toBeVisible();
    await owner.getByRole('navigation', { name: 'Pay sections' }).getByRole('button', { name: 'Pay setup', exact: true }).click();
    const setup = owner.getByRole('region', { name: 'Pay setup' });
    await setup.getByLabel('How often').selectOption('weekly');
    await setup.getByLabel('Pay day').selectOption(payDay);
    await setup.getByRole('button', { name: 'Save pay settings' }).click();
    await expect(owner.getByText('Pay settings saved.')).toBeVisible();

    await owner.getByRole('navigation', { name: 'Pay sections' }).getByRole('button', { name: 'Team pay', exact: true }).click();
    const row = owner.locator('.pay-table tbody tr').filter({ hasText: 'Pay employee' });
    await expect(row).toContainText('Needs rate');
    await row.getByRole('button', { name: /Set up/u }).click();
    const person = owner.getByRole('dialog');
    await person.getByLabel('Hourly rate').fill('15');
    await person.getByRole('button', { name: 'Save pay setup' }).click();
    await expect(owner.getByText('Pay setup saved for Pay employee.')).toBeVisible();
    await person.getByRole('button', { name: 'Close' }).click();
    await expect(row).toContainText('$120.00');
    await expect(row).toContainText('Not paid');
    await owner.screenshot({ path: info.outputPath('team-pay.png'), fullPage: true });

    await row.getByRole('button', { name: 'Pay Pay employee', exact: true }).click();
    const pay = owner.getByRole('dialog');
    await pay.getByLabel('Amount to pay now').fill('50.00');
    await expect(pay.getByRole('button', { name: 'Pay $50.00' })).toBeDisabled();
    const slip = Buffer.from(await owner.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 300;
      const context = canvas.getContext('2d'); if (context === null) throw new Error('No canvas');
      context.fillStyle = '#fff'; context.fillRect(0, 0, 400, 300); context.fillStyle = '#000'; context.fillText('PAY SLIP $50.00', 40, 150);
      const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.9); }); if (blob === null) throw new Error('No JPEG');
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }));
    await pay.getByLabel('Photo of the signed slip or check: choose photo or file').setInputFiles({ name: 'slip.jpg', mimeType: 'image/jpeg', buffer: slip });
    await expect(pay.getByRole('status').filter({ hasText: 'Photo ready.' })).toBeVisible({ timeout: 60_000 });
    await expect(pay.getByText(/After this:/u)).toContainText('Part paid');
    await owner.screenshot({ path: info.outputPath('pay-dialog.png') });
    const saved = owner.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v1/pay/record');
    await pay.getByRole('button', { name: 'Pay $50.00' }).click();
    expect((await saved).status()).toBe(201);
    await expect(row).toContainText('Part paid');
    await expect(row).toContainText('$70.00');

    const employeeContext = await actorContext(browser, worker, 'UTC'), page = await employeeContext.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/pay?location=${location}`);
    const hero = page.getByRole('region', { name: /Pay at/u }).first();
    await expect(hero).toContainText('$120.00');
    await expect(hero).toContainText('$70.00');
    await expect(page.getByText('Your rate: $15.00 an hour', { exact: false })).toBeVisible();
    await page.screenshot({ path: info.outputPath('my-pay.png'), fullPage: true });
    expect(await noSideScroll(page)).toBe(true);
    await owner.setViewportSize({ width: 390, height: 844 });
    expect(await noSideScroll(owner)).toBe(true);
    await Promise.all([ownerContext.close(), employeeContext.close()]);
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
