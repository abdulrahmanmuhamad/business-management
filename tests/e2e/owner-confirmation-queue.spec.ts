import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createManagerAdvance, setEffectiveRate } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool, withInspectionTenant } from './bm013-http-helpers';

test('D-46 owner confirms one queued item and reverses another with a reason', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic confirmation queue');
  const location = target.locations[0];
  const subject = await createTenantActor(pool, target, 'manager', [location], 'queue-manager');
  const relation = subject.employeeLocationIds[0] ?? '';
  const advance = await createManagerAdvance(pool, { sessionId: target.owner.sessionId, locationId: location, employeeLocationId: relation,
    amount: { currency: 'USD', minorUnits: '7500' }, idempotencyKey: randomUUID() });
  const rate = await setEffectiveRate(pool, { sessionId: target.owner.sessionId, locationId: location, employeeLocationId: relation, hourlyRate: '15',
    currency: 'USD', effectiveFrom: '2026-01-01T00:00:00Z', effectiveUntil: null, idempotencyKey: randomUUID() });
  // The queue rows a manager's own advance and own rate would create (the triggering flows are covered by database tests).
  await withInspectionTenant(inspect, target.tenantId, (client) => client.query(
    `INSERT INTO bm.owner_confirmations (tenant_id, location_id, kind, target_type, target_id, actor_membership_id)
     VALUES ($1,$2,'own_advance','payroll_advance',$3,$4), ($1,$2,'own_pay_rate','employee_rate',$5,$4)`,
    [target.tenantId, location, advance.id, subject.membershipId, rate.id]));
  const context = await actorContext(browser, target.owner);
  const page = await context.newPage();
  const status = async (kind: string) => (await withInspectionTenant(inspect, target.tenantId, (client) => client.query<{ status: string }>(
    'SELECT status FROM bm.owner_confirmations WHERE tenant_id=$1 AND kind=$2', [target.tenantId, kind]))).rows[0]?.status;
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/?location=${location}`);
    const queue = page.getByRole('region', { name: /Waiting for your confirmation/ });
    await expect(page.getByRole('heading', { name: 'Waiting for your confirmation (2)' })).toBeVisible();
    await expect(queue.getByText('Someone set their own pay rate')).toBeVisible();
    await expect(queue.getByText('Someone approved their own advance')).toBeVisible();

    // confirm the rate
    await queue.getByRole('listitem').filter({ hasText: 'own pay rate' }).getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Waiting for your confirmation (1)' })).toBeVisible();
    expect(await status('own_pay_rate')).toBe('confirmed');

    // reverse the advance with a reason
    const advanceItem = queue.getByRole('listitem').filter({ hasText: 'own advance' });
    await advanceItem.getByRole('button', { name: 'Reverse…' }).click();
    await expect(advanceItem.getByRole('button', { name: 'Reverse this entry' })).toBeDisabled();
    await advanceItem.getByLabel('Reason for reversing').fill('Entered by mistake');
    await advanceItem.getByRole('button', { name: 'Reverse this entry' }).click();
    await expect(page.getByRole('heading', { name: /Waiting for your confirmation/ })).toHaveCount(0);
    expect(await status('own_advance')).toBe('reversed');

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await page.screenshot({ path: info.outputPath('owner-queue-after.png'), fullPage: true });
  } finally {
    await context.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});

// Codex DASH-05 (PR 3): a failed load is not "nothing waiting".
test('the owner sees that the confirmation list could not be loaded, and can try again', async ({ browser }) => {
  const pool = runtimePool();
  const target = await createHttpTenant(pool, 'Synthetic confirmation queue failure');
  const context = await actorContext(browser, target.owner);
  const page = await context.newPage();
  try {
    let fail = true;
    await page.route('**/api/v1/owner-confirmations', async (route) => {
      if (fail) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'BM503', message: 'Unavailable' } }) });
      else await route.continue();
    });
    await page.goto(`/?location=${target.locations[0]}`);
    // The list reloads with the overview (audit UXN-03): wait for the overview so the failure shown is the settled one.
    await expect(page.getByText(/^Checked \d/u)).toBeVisible();
    await expect(page.getByText('The list couldn’t be loaded, so something may still be waiting.')).toBeVisible();
    fail = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('The list couldn’t be loaded, so something may still be waiting.')).toHaveCount(0);
  } finally { await context.close(); await pool.end(); }
});

// Audit UXN-03: Home's sections follow one refresh signal. A decision in another tab of the same browser, and a change
// by someone else seen on return (back/forward here), update the overview and the queue without reloading the page.
test('a decision in another tab and a change by someone else show on the open Home without a reload', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic refresh together');
  const location = target.locations[0];
  const subject = await createTenantActor(pool, target, 'manager', [location], 'refresh-manager');
  const relation = subject.employeeLocationIds[0] ?? '';
  const advance = await createManagerAdvance(pool, { sessionId: target.owner.sessionId, locationId: location, employeeLocationId: relation,
    amount: { currency: 'USD', minorUnits: '2500' }, idempotencyKey: randomUUID() });
  const queue = (kind: string, type: string, id: string) => withInspectionTenant(inspect, target.tenantId, (client) => client.query(
    `INSERT INTO bm.owner_confirmations (tenant_id, location_id, kind, target_type, target_id, actor_membership_id) VALUES ($1,$2,$3,$4,$5,$6)`,
    [target.tenantId, location, kind, type, id, subject.membershipId]));
  await queue('own_advance', 'payroll_advance', advance.id);
  const context = await actorContext(browser, target.owner);
  const first = await context.newPage(), second = await context.newPage();
  try {
    let overviewLoads = 0;
    first.on('request', (request) => { if (request.url().includes('/api/v1/landing?')) overviewLoads += 1; });
    await first.goto(`/?location=${location}`);
    await second.goto(`/?location=${location}`);
    await expect(first.getByRole('heading', { name: 'Waiting for your confirmation (1)' })).toBeVisible();
    await expect(first.getByText(/^Checked \d/u)).toBeVisible();
    const before = overviewLoads;
    // Confirmed in the second tab: the first tab's queue and overview reload by themselves.
    await second.getByRole('region', { name: /Waiting for your confirmation/ }).getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect(second.getByRole('heading', { name: /Waiting for your confirmation/ })).toHaveCount(0);
    await expect(first.getByRole('heading', { name: /Waiting for your confirmation/ })).toHaveCount(0);
    await expect.poll(() => overviewLoads).toBeGreaterThan(before);
    // Someone else's change (a new item) shows when the page is shown again from back/forward.
    const rate = await setEffectiveRate(pool, { sessionId: target.owner.sessionId, locationId: location, employeeLocationId: relation, hourlyRate: '16',
      currency: 'USD', effectiveFrom: '2026-01-01T00:00:00Z', effectiveUntil: null, idempotencyKey: randomUUID() });
    await queue('own_pay_rate', 'employee_rate', rate.id);
    await first.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(first.getByRole('heading', { name: 'Waiting for your confirmation (1)' })).toBeVisible();
  } finally {
    await context.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
