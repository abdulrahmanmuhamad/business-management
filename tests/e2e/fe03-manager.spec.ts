import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion, createSafeDrop, revokePermission } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, grantPermission, inspectionPool, runtimePool } from './bm013-http-helpers';
import { moveDate } from '../../apps/web/lib/employee-presentation';

for (const width of [390, 440, 768, 1280, 1440]) test(`FE03 manager location authority and presentation ${width}`, async ({ browser }, info) => {
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic FE03');
  const manager = await createTenantActor(pool, target, 'manager', target.locations.slice(0, 2), 'Synthetic manager with a long display name');
  const [a, b, c] = target.locations;
  const context = await actorContext(browser, manager);
  const page = await context.newPage();
  await page.setViewportSize({ width, height: 956 });
  try {
    // Synthetic fixture policy only: manager defaults include delegation ceilings
    // that cannot all be revoked through the owner's bounded delegation command.
    await inspect.query("UPDATE bm.permission_grants SET actions=ARRAY['view']::text[],can_delegate=false,fields=CASE WHEN feature='operations' THEN ARRAY['operations.*','operations.vendors']::text[] ELSE fields END WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND revoked_at IS NULL", [target.tenantId, manager.membershipId, b]);
    await grantOperations(pool, target, manager, a);
    await grantPermission(pool, target, manager, a, 'schedules', ['view'], ['schedule']);
    await grantPermission(pool, target, manager, a, 'financial_reports', ['view'], ['reports.*']);
    await grantOperations(pool, target, manager, b, ['view']);
    await grantPermission(pool, target, manager, b, 'schedules', ['view'], ['schedule']);
    const relation = manager.employeeLocationIds[0]; if (!relation) throw Error('Missing synthetic employee-location relationship');
    const date = new Date().toISOString().slice(0, 10);
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: a, label: 'Synthetic readable shift cases', idempotencyKey: randomUUID() });
    await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(), assignments: [['08:00:00', '08:15:00'], ['08:15:00', '09:00:00'], ['09:00:00', '10:00:00'], ['15:00:00', '16:00:00'], ['23:00:00', '01:00:00']].map(([start, end]) => ({ employeeLocationId: relation, localDate: date, localStartAt: `${date}T${start}`, localEndAt: `${start === '23:00:00' ? moveDate(date, 1) : date}T${end}`, resolvedStartAt: `${date}T${start}Z`, resolvedEndAt: `${start === '23:00:00' ? moveDate(date, 1) : date}T${end}Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false })) });
    await createSafeDrop(pool, { sessionId: target.owner.sessionId, locationId: a, category: 'Reg Safe', occurredAt: new Date().toISOString(), pncMachineId: null, amount: { currency: 'USD', minorUnits: '12345' }, idempotencyKey: randomUUID() });
    await page.goto(`/?location=${a}`);
    await expect(page.getByRole('heading', { name: 'Your location, at a glance' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^Today.s checklist$/u })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Daily submissions' })).toBeVisible();
    await expect(page.getByText('Loading operational sources…')).toHaveCount(0);
    for (const [index, route] of ['/', '/operations', '/schedule', '/workforce', '/pay', '/settings', '/reports', '/workspace'].entries()) {
      await page.goto(`${route}?location=${a}`); await expect(page.locator('main h1').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      if (route === '/schedule') {
        expect(await page.locator('.team-calendar-shift').count()).toBeGreaterThanOrEqual(5);
        const firstDay = page.locator('.team-calendar-row > section').filter({ has: page.locator('.team-calendar-shift') }).first();
        for (const [index, time] of ['8:00 AM', '8:15 AM', '9:00 AM', '3:00 PM', '11:00 PM'].entries()) await expect(firstDay.locator('.team-calendar-shift summary').nth(index)).toContainText(time);
        await expect(page.locator('.team-calendar-shift summary').filter({ hasText: 'Overnight' })).toHaveCount(1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
      await page.screenshot({ path: info.outputPath(`manager-${index}-${width}.png`), fullPage: true });
    }
    await page.goto(`/operations?location=${a}`);
    const vendors = page.locator('form').filter({ has: page.getByRole('heading', { name: 'New Vendor', exact: true }) });
    await vendors.getByLabel('Vendor name').fill(`Synthetic FE03 vendor ${randomUUID()}`);
    const saved = page.waitForResponse(response => response.url().includes(`/locations/${a}/vendors`) && response.request().method() === 'POST');
    await vendors.getByRole('button', { name: 'Add Vendor', exact: true }).click();
    const response = await saved; expect(response.status()).toBe(201);
    const record = await response.json() as { id: string };
    expect((await page.request.get(`/api/v1/locations/${a}/vendors/${record.id}`)).status()).toBe(200);
    expect((await inspect.query('SELECT id FROM bm.permanent_vendors WHERE tenant_id=$1 AND id=$2', [target.tenantId, record.id])).rowCount).toBe(1);
    await page.goto(`/operations?location=${b}`);
    await expect(page.getByRole('heading', { name: 'New Safe Drop', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'New Vendor', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Safe Drop Totals', exact: true })).toBeVisible();
    const denied = await page.request.get(`/api/v1/locations/${c}/dashboard?business_date=${date}`);
    expect(denied.status()).toBe(403);
    expect(await denied.text()).not.toContain('Synthetic FE03 location C');
    await page.goto(`/schedule?location=${b}`);
    await expect(page.getByRole('heading', { name: 'Schedule Draft', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Shift Template', exact: true })).toHaveCount(0);
    let writes = 0; page.on('request', request => { if (request.method() === 'POST' && request.url().includes('/api/v1/')) writes++; });
    // Phase 4: unfinished features are not shown at all
    await expect(page.getByText(/Coming soon/u)).toHaveCount(0);
    expect(writes).toBe(0);
    await context.storageState({ path: info.outputPath('manager-storage.json') });
    await writeFile(info.outputPath('manager-scope.json'), JSON.stringify({ a, b, c, date }));
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('FE03 overview preserves transient data, fences location races and clears actual revocation', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Synthetic FE03 recovery');
  const manager = await createTenantActor(pool, target, 'manager', target.locations.slice(0, 2), 'Recovery manager');
  const context = await actorContext(browser, manager), page = await context.newPage();
  const [a, b] = target.locations;
  try {
    await grantOperations(pool, target, manager, a, ['view']); await grantOperations(pool, target, manager, b, ['view']);
    await page.goto(`/?location=${a}`); await expect(page.getByRole('heading', { name: /^Today.s checklist$/u })).toBeVisible();
    await page.route(`**/locations/${a}/dashboard?*`, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'UNAVAILABLE' } }) }), { times: 1 });
    await page.getByRole('button', { name: 'Refresh overview', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Temporarily unavailable' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^Today.s checklist$/u })).toBeVisible();
    await page.getByRole('button', { name: 'Refresh overview', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Temporarily unavailable' })).toHaveCount(0);
    let release = () => {}; const held = new Promise<void>(resolve => { release = resolve; });
    let finished = () => {}; const completed = new Promise<void>(resolve => { finished = resolve; });
    await page.route(`**/locations/${a}/dashboard?*`, async route => { const response = await route.fetch(); await held; try { await route.fulfill({ response }); } catch { /* Old navigation can abort this task-controlled response. */ } finally { finished(); } }, { times: 1 });
    const requested = page.waitForRequest(request => request.url().includes(`/locations/${a}/dashboard?`));
    await page.getByRole('button', { name: 'Refresh overview', exact: true }).click(); await requested;
    await page.locator('#shell-location').selectOption(b); await page.getByRole('form', { name: 'Location selection' }).getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Synthetic FE03 recovery location B', exact: true })).toBeVisible();
    release(); await completed;
    await expect(page.getByRole('heading', { name: 'Synthetic FE03 recovery location A', exact: true })).toHaveCount(0);
    const grants = await inspect.query<{ id: string; version: number }>("SELECT id,version FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature='operations' AND revoked_at IS NULL", [target.tenantId, manager.membershipId, b]);
    for (const grant of grants.rows) await revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
    await page.getByRole('button', { name: 'Refresh overview', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Protected information has been cleared.' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /^Today.s checklist$/u })).toHaveCount(0);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('FE03 manager Pay retains drafts on transient discovery and clears revoked private authority', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE03 private recovery');
  const manager = await createTenantActor(pool, target, 'manager', target.locations.slice(0, 1), 'Private recovery manager');
  const location = target.locations[0];
  await grantOperations(pool, target, manager, location, ['view', 'create']);
  const privateGrant = await grantPermission(pool, target, manager, location, 'operations', ['view', 'create'], ['operations.*', 'payroll']);
  const context = await actorContext(browser, manager), page = await context.newPage();
  try {
    await page.goto(`/pay?location=${location}`);
    await page.getByRole('button', { name: 'Advances', exact: true }).click();
    const form = page.locator('form').filter({ has: page.getByRole('heading', { name: 'Manager-Recorded Advance', exact: true }) });
    await expect(form).toBeVisible(); await form.getByLabel('Amount', { exact: true }).fill('12.34');
    await page.waitForLoadState('networkidle');
    await page.route(`**/locations/${location}/discovery?kind=person&*`, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'UNAVAILABLE' } }) }), { times: 1 });
    await page.getByRole('button', { name: 'Refresh Payroll Options', exact: true }).click();
    await expect(form.getByText('Results unavailable. Retry the search.', { exact: true })).toBeVisible();
    await expect(form.getByLabel('Amount', { exact: true })).toHaveValue('12.34');
    await page.getByRole('button', { name: 'Team pay', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Team pay periods', exact: true })).toBeVisible();
    await page.goto(`/operations?location=${location}`); await page.waitForLoadState('networkidle');
    await expect(page.locator('#new-payout select[name=purpose] option[value=Payroll]')).toHaveJSProperty('disabled', true);
    await expect(page.locator('#new-payout select[name=purpose]')).toHaveValue('Vendor');
    const purpose = page.locator('#new-payout select[name=purpose]');
    await purpose.focus(); await purpose.press('ArrowDown');
    await expect(purpose).toHaveValue('Owner Expense');
    await purpose.press('ArrowUp'); await expect(purpose).toHaveValue('Vendor');
    await expect(page.getByText('No eligible employee assignment is available through your current access.', { exact: false })).toBeVisible();
    await page.goto(`/pay?location=${location}`); await page.getByRole('button', { name: 'Advances', exact: true }).click(); await expect(form).toBeVisible();
    await revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: privateGrant, expectedVersion: 1, idempotencyKey: randomUUID() });
    // The page may notice the revocation by itself and remove the button before this click lands;
    // either way the assertions below require the protected controls to be gone.
    await page.getByRole('button', { name: 'Refresh Payroll Options', exact: true }).click({ timeout: 3000 }).catch(() => undefined);
    await expect(page.getByRole('alert').filter({ hasText: 'Protected pay information' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Manager-Recorded Advance', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Team pay periods', exact: true })).toHaveCount(0);
    await page.goto('/workspace?view=pay');
    await expect(page.getByRole('heading', { name: 'My pay', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Request an advance', exact: true })).toBeVisible();
  } finally { await context.close(); await pool.end(); }
});

test('FE03 legacy builder gap preserves authorized assignments and rechecks revocation', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE03 legacy scope');
  const location = target.locations[0];
  const manager = await createTenantActor(pool, target, 'manager', [location], 'Synthetic legacy manager');
  await grantOperations(pool, target, manager, location, ['view']);
  const grant = await grantPermission(pool, target, manager, location, 'schedules', ['view', 'create', 'edit'], ['schedule']);
  const relation = manager.employeeLocationIds[0]; if (!relation) throw Error('Missing synthetic relationship');
  const date = new Date().toISOString().slice(0, 10);
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: location, label: 'Synthetic legacy publication', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(), assignments: [{ employeeLocationId: relation, localDate: date, localStartAt: `${date}T08:00:00`, localEndAt: `${date}T09:00:00`, resolvedStartAt: `${date}T08:00:00Z`, resolvedEndAt: `${date}T09:00:00Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: [], overlapApproved: false }] });
  const context = await actorContext(browser, manager), page = await context.newPage();
  try {
    await page.goto(`/schedule?location=${location}&builder=legacy`);
    await expect(page.getByText('Builder details are unavailable for this older publication', { exact: false })).toBeVisible();
    await expect(page.locator('.team-calendar-shift')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'Schedule Draft', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Shift Template', exact: true })).toBeVisible();
    await page.route(`**/api/v1/locations/${location}/schedules/${draft.scheduleVersionId}`, async route => {
      await revokePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, grantId: grant, expectedVersion: 1, idempotencyKey: randomUUID() });
      await route.continue();
    });
    await page.reload();
    await expect(page.getByRole('alert').filter({ hasText: 'Schedule access denied or revoked' })).toBeVisible();
    await expect(page.locator('.team-calendar-shift')).toHaveCount(0);
    expect((await context.request.get(`/api/v1/locations/${location}/assignments?limit=1`, { headers: { origin: 'http://localhost:3100' } })).status()).toBe(404);
  } finally { await context.close(); await pool.end(); }
});
