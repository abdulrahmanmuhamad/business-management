import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { delegatePermission } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool } from './bm013-http-helpers';
const reads = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const headers = () => ({ ...mutationHeaders(randomUUID()), 'sec-fetch-site': 'same-origin' });
const queue = (page: Page) => page.locator('section.record-panel').filter({ has: page.getByRole('heading', { name: 'Review Queue', exact: true }) });
const correction = (page: Page) => page.locator('form').filter({ has: page.getByRole('heading', { name: 'Correct Record', exact: true }) });
const decision = (page: Page) => page.locator('form').filter({ has: page.getByRole('heading', { name: 'Review Decision', exact: true }) });

test('FE03 R2 manager executes server-authorized review and persists original work detail', async ({ browser }, info) => {
  const pool = runtimePool(), sql = inspectionPool(), target = await createHttpTenant(pool, 'fe03-r2-review');
  const [a, b] = target.locations;
  const manager = await createTenantActor(pool, target, 'manager', [a, b], 'r2-manager');
  const viewer = await createTenantActor(pool, target, 'manager', [a], 'r2-viewer');
  const unauthorized = await createTenantActor(pool, target, 'manager', [a], 'r2-no-grant');
  const employee = await createTenantActor(pool, target, 'employee', [a, b], 'r2-employee');
  const grant = (actor: typeof manager, locationId: string, actions: readonly ('view' | 'edit' | 'approve')[], fields: readonly string[]) => {
    if (!actor.membershipId) throw Error('Missing membership');
    return delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: actor.membershipId,
      grant: { locationId, feature: 'operations', actions, fields, canDelegate: false }, idempotencyKey: randomUUID() });
  };
  await grant(manager, a, ['view', 'edit', 'approve'], ['operations.*', 'payroll']);
  await grant(manager, b, ['view'], ['operations.*']);
  await grant(viewer, a, ['view'], ['operations.*']);
  await sql.query("UPDATE bm.locations SET timezone='America/New_York' WHERE tenant_id=$1", [target.tenantId]);
  const worker = await actorContext(browser, employee), ctx = await actorContext(browser, manager, 'America/Los_Angeles');
  const viewerContext = await actorContext(browser, viewer), unauthorizedContext = await actorContext(browser, unauthorized);
  try {
    const body = { employee_location_id: employee.employeeLocationIds[0], starts_at: '2026-10-06T10:00:00Z', ends_at: '2026-10-06T12:00:00Z',
      breaks: [{ starts_at: '2026-10-06T10:30:00Z', ends_at: '2026-10-06T10:45:00Z' }], reason: 'R2 manager review source' };
    const response = await worker.request.post('/api/v1/me/unscheduled-work', { headers: headers(), data: body });
    expect(response.status()).toBe(201); const original = await response.json() as { id: string; starts_at: string; ends_at: string; breaks: readonly { starts_at: string; ends_at: string }[] };
    const list = await ctx.request.get('/api/v1/unscheduled-work?limit=25', { headers: reads });
    expect(list.status()).toBe(200); const listed = await list.json() as { items: { id: string }[] };
    expect(listed.items.some(item => item.id === original.id)).toBe(true);
    const page = await ctx.newPage(); const document = await page.goto(`/workforce?location=${a}`);
    if (!document) throw Error("Missing workforce document");
    await info.attach("workforce-capability-response.html", { body: await document.body(), contentType: "text/html" });
    await page.getByRole('button', { name: 'Work requests', exact: true }).click();
    await expect(queue(page).getByRole('button')).toHaveCount(1);
    // Actual location selector navigation must not carry A's action into read-only B.
    await page.getByLabel('Location', { exact: true }).selectOption(b);
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`location=${b}`));
    await expect(page.getByRole('heading', { name: 'Hours', exact: true })).toBeVisible();
    await expect(queue(page)).toHaveCount(0);
    await page.getByLabel('Location', { exact: true }).selectOption(a);
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await page.getByRole('button', { name: 'Work requests', exact: true }).click();
    await expect(queue(page).getByRole('button')).toHaveCount(1);
    await page.waitForLoadState('networkidle');
    await queue(page).getByRole('button').click();
    await correction(page).locator('textarea[name=reason]').fill('R2 manager reason-only correction');
    const correctedResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/unscheduled-work/${original.id}/corrections`));
    await correction(page).getByRole('button', { name: 'Save Correction', exact: true }).click();
    const corrected = await correctedResponse; expect(corrected.status()).toBe(200);
    expect(corrected.request().postDataJSON()).toMatchObject({ starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks });
    await expect(page.getByRole('status').filter({ hasText: 'Correction saved with the original record retained.' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await queue(page).getByRole('button').click();
    const approvedResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/unscheduled-work/${original.id}/decision`));
    await decision(page).getByRole('button', { name: 'Save Decision', exact: true }).click();
    const approved = await approvedResponse; expect(approved.status()).toBe(200);
    const approvedBody = await approved.json() as { approved_time_log_id: string };
    const read = await worker.request.get(`/api/v1/me/unscheduled-work/${original.id}`, { headers: reads });
    expect(read.status()).toBe(200); const current = await read.json();
    expect(current).toMatchObject({ version: 3, state: 'approved', grants_live_access: false, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks });
    const persisted = (await sql.query('SELECT worked_seconds FROM bm.time_log_revisions WHERE tenant_id=$1 AND time_log_id=$2', [target.tenantId, approvedBody.approved_time_log_id])).rows;
    expect(persisted).toEqual([{ worked_seconds: '6300.000000' }]);
    for (const control of [viewerContext, unauthorizedContext]) {
      const controlPage = await control.newPage(); await controlPage.goto(`/workforce?location=${a}`); await controlPage.waitForLoadState('networkidle');
      await expect(queue(controlPage)).toHaveCount(0); await expect(decision(controlPage)).toHaveCount(0);
      const denied = await control.request.post(`/api/v1/unscheduled-work/${original.id}/decision`, { headers: headers(), data: { expected_version: 3, decision: 'reject', notes: 'Denied control' } });
      expect([403, 404]).toContain(denied.status());
      const deniedCorrection = await control.request.post(`/api/v1/unscheduled-work/${original.id}/corrections`, { headers: headers(), data: { expected_version: 3, starts_at: original.starts_at, ends_at: original.ends_at, breaks: original.breaks, reason: 'Denied correction control' } });
      expect([403, 404]).toContain(deniedCorrection.status());
    }
    const unchanged = await worker.request.get(`/api/v1/me/unscheduled-work/${original.id}`, { headers: reads });
    expect(await unchanged.json()).toEqual(current);
    const grants = (await sql.query('SELECT feature,actions,fields,location_id FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND revoked_at IS NULL', [target.tenantId, manager.membershipId])).rows;
    expect(grants.some((row: { feature: string }) => row.feature === 'payroll')).toBe(false);
    await info.attach('review-persistence.json', { body: JSON.stringify({ original, listed, corrected: await corrected.json(), current, persisted, grants }, null, 2), contentType: 'application/json' });
  } finally { await Promise.all([worker.close(), ctx.close(), viewerContext.close(), unauthorizedContext.close()]); await pool.end(); await sql.end(); }
});

test('FE03 R2 review denial clears actions and fences delayed authority across location changes', async ({ browser }, info) => {
  const pool = runtimePool(), sql = inspectionPool(), target = await createHttpTenant(pool, 'fe03-r2-revocation');
  const [a, b] = target.locations;
  const manager = await createTenantActor(pool, target, 'manager', [a, b], 'r2-revocable');
  const employee = await createTenantActor(pool, target, 'employee', [a, b], 'r2-worker');
  if (!manager.membershipId) throw Error('Missing membership');
  for (const locationId of [a, b]) await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: manager.membershipId,
    grant: { locationId, feature: 'operations', actions: ['view', 'approve'], fields: ['operations.*'], canDelegate: false }, idempotencyKey: randomUUID() });
  const worker = await actorContext(browser, employee), ctx = await actorContext(browser, manager);
  try {
    const records: { id: string }[] = [];
    for (const employeeLocation of employee.employeeLocationIds) {
      const created = await worker.request.post('/api/v1/me/unscheduled-work', { headers: headers(), data: { employee_location_id: employeeLocation,
        starts_at: '2026-10-06T10:00:00Z', ends_at: '2026-10-06T12:00:00Z', breaks: [], reason: 'R2 isolated location review' } });
      expect(created.status()).toBe(201); records.push(await created.json() as { id: string });
    }
    const page = await ctx.newPage(); await page.goto(`/workforce?location=${a}`);
    await page.getByRole('button', { name: 'Work requests', exact: true }).click();
    await expect(queue(page).getByRole('button')).toHaveCount(1);
    await page.waitForLoadState('networkidle');
    await queue(page).getByRole('button').click();
    // Approval alone does not grant the Operations edit/payroll correction chain.
    await expect(correction(page)).toHaveCount(0); await expect(decision(page)).toBeVisible();
    let release!: () => void, captured!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { captured = resolve; });
    await page.route('**/api/v1/unscheduled-work?*', async route => { const response = await route.fetch(); captured(); await held; await route.fulfill({ response }); });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click(); await ready;
    await sql.query("UPDATE bm.permission_grants SET actions=ARRAY['view']::text[] WHERE tenant_id=$1 AND membership_id=$2 AND location_id=$3 AND feature='operations'", [target.tenantId, manager.membershipId, a]);
    const denial = page.waitForResponse(r => r.request().method() === 'POST' && r.url().includes('/decision'));
    await decision(page).getByRole('button', { name: 'Save Decision', exact: true }).click();
    expect([403, 404]).toContain((await denial).status());
    await expect(page.getByRole('alert').filter({ hasText: 'Access denied or revoked' })).toBeVisible();
    release(); await page.waitForLoadState('networkidle'); await expect(queue(page)).toHaveCount(0); await expect(decision(page)).toHaveCount(0);
    await page.unroute('**/api/v1/unscheduled-work?*');
    await page.reload(); await expect(page.getByRole('heading', { name: 'Hours', exact: true })).toBeVisible(); await expect(queue(page)).toHaveCount(0);
    // Hold B's authorized response, then navigate to revoked A before releasing it.
    let releaseB!: () => void, capturedB!: () => void;
    const heldB = new Promise<void>(resolve => { releaseB = resolve; }), readyB = new Promise<void>(resolve => { capturedB = resolve; });
    await page.route('**/api/v1/unscheduled-work?*', async route => { const response = await route.fetch(); capturedB(); await heldB; await route.fulfill({ response }); });
    await page.getByLabel('Location', { exact: true }).selectOption(b); await page.getByRole('button', { name: 'Apply', exact: true }).click(); await readyB;
    await page.getByLabel('Location', { exact: true }).selectOption(a); await page.getByRole('button', { name: 'Apply', exact: true }).click(); await expect(page).toHaveURL(new RegExp(`location=${a}`));
    releaseB(); await page.waitForLoadState('networkidle'); await expect(queue(page)).toHaveCount(0); await expect(decision(page)).toHaveCount(0);
    const current = await worker.request.get(`/api/v1/me/unscheduled-work/${records[0]?.id}`, { headers: reads });
    expect(await current.json()).toMatchObject({ version: 1, state: 'pending', grants_live_access: false });
    await info.attach('denial-readback.json', { body: JSON.stringify(await current.json()), contentType: 'application/json' });
  } finally { await worker.close(); await ctx.close(); await pool.end(); await sql.end(); }
});
