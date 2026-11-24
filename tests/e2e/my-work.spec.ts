import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool, type HttpTenant } from './bm013-http-helpers';

// Owner screenshot, 23 Nov 2026 (Codex DASH-01): at 9:26 AM an employee's Home showed the store's POS and EBT as
// "Missing work" and Fuel as "Needs attention" while the day was still running. Home now lists only what this
// employee owes on their own shift, as "To do" until it is due, and each task opens its own page and date.
type Pool = ReturnType<typeof runtimePool>;
async function shift(pool: Pool, target: HttpTenant, location: string, relations: readonly { relation: string; duties: readonly string[] }[]) {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const start = new Date(now - 3600_000).toISOString(), end = new Date(now + 3 * 3600_000).toISOString();
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic my work', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: relations.map((item) => ({ employeeLocationId: item.relation, localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
      resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations', ...item.duties], overlapApproved: false })) });
}

test('Employee Home lists only their own tasks, as To do, with links to the exact page', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic my work'), location = target.locations[0] ?? '';
  const closer = await createTenantActor(pool, target, 'employee', [location], 'closer');
  const cashier = await createTenantActor(pool, target, 'employee', [location], 'cashier');
  await shift(pool, target, location, [{ relation: closer.employeeLocationIds[0] ?? '', duties: ['pos_report'] }, { relation: cashier.employeeLocationIds[0] ?? '', duties: [] }]);
  const closerContext = await actorContext(browser, closer), cashierContext = await actorContext(browser, cashier);
  try {
    const page = await closerContext.newPage();
    await page.goto(`/?location=${location}`);
    const card = page.getByRole('region', { name: 'Your next steps' });
    const task = card.getByRole('link', { name: /POS day report/u });
    await expect(task).toBeVisible();
    await expect(task).toContainText('To do');
    await expect(task).toHaveAttribute('href', new RegExp(`^/pos\\?location=${location}&date=\\d{4}-\\d{2}-\\d{2}&tab=day$`, 'u'));
    await expect(card.getByText('1 left for your shift.')).toBeVisible();
    // No store-wide status on an employee's Home.
    await expect(page.getByText(/Missing work|Needs attention/u)).toHaveCount(0);
    // The upload shortcut opens the POS page itself, not a link to a spot that does not exist.
    await expect(page.getByRole('link', { name: 'Upload POS' })).toHaveAttribute('href', new RegExp(`^/pos\\?location=${location}&date=`, 'u'));
    await page.screenshot({ path: info.outputPath('employee-my-work.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await task.click();
    await expect(page).toHaveURL(/\/pos\?location=.*tab=day/u);

    const other = await cashierContext.newPage();
    await other.goto(`/?location=${location}`);
    await expect(other.getByRole('region', { name: 'Your next steps' }).getByText('Nothing is waiting for you right now.')).toBeVisible();
    await expect(other.getByText(/POS day report/u)).toHaveCount(0);
  } finally { await closerContext.close(); await cashierContext.close(); await pool.end(); }
});
