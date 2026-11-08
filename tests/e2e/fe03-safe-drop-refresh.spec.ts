import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { changeLocationAssignment, delegatePermission } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool, withInspectionTenant } from './bm013-http-helpers';

const reads = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const headers = () => ({ ...mutationHeaders(randomUUID()), 'sec-fetch-site': 'same-origin' });
const correction = (page: Page) => page.locator('form').filter({ has: page.getByRole('heading', { name: 'Correct Safe Drop', exact: true }) });
const cancellation = (page: Page) => page.locator('form').filter({ has: page.getByRole('heading', { name: 'Cancel Safe Drop', exact: true }) });
const list = (page: Page) => page.locator('section.record-panel').filter({ has: page.getByRole('heading', { name: 'Safe Drops', exact: true }) });
const detail = (page: Page) => page.getByRole('region', { name: 'Transaction detail', exact: true });

async function fixture(browser: Parameters<typeof actorContext>[0]) {
  const pool = runtimePool(), sql = inspectionPool(), target = await createHttpTenant(pool, 'mand-qa01');
  const [a, b] = target.locations;
  const manager = await createTenantActor(pool, target, 'manager', [a, b], 'mand-manager');
  if (!manager.membershipId) throw Error('Missing manager membership');
  for (const locationId of [a, b]) await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId,
    subjectMembershipId: manager.membershipId, grant: { locationId, feature: 'operations', actions: ['view', 'create', 'edit', 'cancel'], fields: ['operations.*'], canDelegate: false }, idempotencyKey: randomUUID() });
  const ctx = await actorContext(browser, manager), page = await ctx.newPage();
  const path = (locationId: string, id: string) => `/api/v1/locations/${locationId}/safe-drops/${id}`;
  const create = async (locationId: string, amount: string) => {
    const response = await ctx.request.post(`/api/v1/locations/${locationId}/safe-drops`, { headers: headers(), data: {
      occurred_at: new Date().toISOString(), shift_assignment_id: null, category: 'Reg Safe', pnc_machine_id: null,
      amount: { currency: 'USD', minor_units: amount }, notes: 'Focused Safe Drop refresh', evidence_ids: [] } });
    expect(response.status()).toBe(201); return await response.json() as { id: string };
  };
  const navigate = async (locationId = a) => {
    await page.goto(`/operations?location=${locationId}&module=cash`);
    await expect(list(page)).toBeVisible(); await page.waitForLoadState('networkidle');
  };
  const save = async (id: string, amount: string) => {
    await correction(page).locator('input[name=amount]').fill(amount);
    const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/safe-drops/${id}/corrections`));
    await correction(page).getByRole('button', { name: 'Save Correction', exact: true }).click();
    const result = await response; expect(result.status()).toBe(200); return await result.json();
  };
  const head = (id: string) => withInspectionTenant(sql, target.tenantId, async client => (await client.query(`SELECT r.current_version,r.current_state,r.original_author_id,s.amount_minor_units::text
    FROM bm.operation_records r JOIN bm.safe_drop_revisions s ON s.tenant_id=r.tenant_id AND s.operation_revision_id=r.current_revision_id
    WHERE r.tenant_id=$1 AND r.id=$2`, [target.tenantId, id])).rows[0]);
  return { pool, sql, target, manager, ctx, page, a, b, path, create, navigate, save, head,
    close: async () => { await ctx.close(); await pool.end(); await sql.end(); } };
}

test('FE03-MAND-QA-01 manager corrects then cancels Safe Drop without reopening', async ({ browser }, info) => {
  const f = await fixture(browser); const { page } = f;
  try {
    await f.navigate();
    const form = page.locator('form').filter({ has: page.getByRole('heading', { name: 'New Safe Drop', exact: true }) });
    await form.locator('input[name=amount]').fill('12.34');
    const createdResponse = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/v1/locations/${f.a}/safe-drops`);
    await form.getByRole('button', { name: 'Save Safe Drop', exact: true }).click();
    const created = await createdResponse; expect(created.status()).toBe(201); const original = await created.json();
    await list(page).getByRole('button').filter({ hasText: '12.34' }).click();
    await expect(correction(page)).toBeVisible(); await expect(cancellation(page)).toBeVisible();
    const mutation = await f.save(original.id, '24.50');
    expect(mutation.safe_drop.capabilities).toBeUndefined();
    const fresh = await f.ctx.request.get(f.path(f.a, original.id), { headers: reads }); expect(fresh.status()).toBe(200);
    const authorized = await fresh.json(); expect(authorized).toMatchObject({ version: 2, status: 'active', capabilities: { can_correct: true, can_cancel: true } });
    expect(await f.head(original.id)).toMatchObject({ current_version: 2, current_state: 'active', amount_minor_units: '2450', original_author_id: f.manager.membershipId });
    if (process.env.FE03_SAFE_DROP_BASELINE === '1') {
      await expect(page.getByText('Safe Drop correction saved and prior revisions retained.', { exact: true })).toBeVisible();
      await expect(correction(page)).toHaveCount(0); await expect(cancellation(page)).toHaveCount(0);
      await detail(page).getByRole('button', { name: 'Close', exact: true }).click();
      await list(page).getByRole('button').filter({ hasText: '24.50' }).click();
    }
    await expect(correction(page)).toBeVisible(); await expect(cancellation(page)).toBeVisible();
    await cancellation(page).locator('textarea[name=reason]').fill('Focused authorized cancellation');
    const cancelledResponse = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/safe-drops/${original.id}/cancellation`));
    await cancellation(page).getByRole('button', { name: 'Cancel Safe Drop', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel Safe Drop', exact: true }).click();
    const cancelled = await cancelledResponse; expect(cancelled.status()).toBe(200);
    expect(await f.head(original.id)).toMatchObject({ current_version: 3, current_state: 'cancelled', amount_minor_units: '2450', original_author_id: f.manager.membershipId });
    const historyResponse = await f.ctx.request.get(`${f.path(f.a, original.id)}/revisions?limit=50`, { headers: reads }); expect(historyResponse.status()).toBe(200);
    const history = await historyResponse.json(); expect(history.items).toHaveLength(3);
    await info.attach('safe-drop-persistence.json', { body: JSON.stringify({ baseline: process.env.FE03_SAFE_DROP_BASELINE === '1', original, mutation, authorized, head: await f.head(original.id), history }, null, 2), contentType: 'application/json' });
  } finally { await f.close(); }
});

test('FE03-MAND-QA-01 failed projection read retries only the read and honors fresh denial', async ({ browser }, info) => {
  const f = await fixture(browser); const { page } = f;
  try {
    const drop = await f.create(f.a, '1234'), path = f.path(f.a, drop.id);
    await f.navigate(); await list(page).getByRole('button').filter({ hasText: '12.34' }).click(); await expect(correction(page)).toBeVisible();
    let corrections = 0;
    page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === `${path}/corrections`) corrections++; });
    await page.route(url => url.pathname === path, route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'SERVICE_UNAVAILABLE', message: 'Focused detail read unavailable', request_id: randomUUID() }) }));
    await f.save(drop.id, '24.50');
    await expect(page.getByRole('button', { name: 'Retry Safe Drop detail', exact: true })).toBeVisible();
    await expect(correction(page)).toHaveCount(0); await expect(cancellation(page)).toHaveCount(0);
    expect(await f.head(drop.id)).toMatchObject({ current_version: 2, amount_minor_units: '2450' });
    await page.unrouteAll({ behavior: 'wait' });
    await page.getByRole('button', { name: 'Retry Safe Drop detail', exact: true }).click();
    await expect(correction(page)).toBeVisible(); await expect(cancellation(page)).toBeVisible(); expect(corrections).toBe(1);
    expect(await f.head(drop.id)).toMatchObject({ current_version: 2, amount_minor_units: '2450' });
    // The next refresh is a genuine denial after normal assignment revocation.
    await page.route(url => url.pathname === path, async route => {
      const assignmentId = f.manager.employeeLocationIds[0]; if (!assignmentId) throw Error('Missing assignment');
      await changeLocationAssignment(f.pool, { tenantId: f.target.tenantId, actorUserId: f.target.owner.userId, assignmentId, role: 'manager', status: 'inactive', activeFrom: '2020-01-01', expectedVersion: 1, idempotencyKey: randomUUID() });
      await route.continue();
    });
    await f.save(drop.id, '25.00');
    await expect(detail(page)).toHaveCount(0); await expect(correction(page)).toHaveCount(0); await expect(cancellation(page)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Retry Safe Drop detail', exact: true })).toHaveCount(0);
    expect(await f.head(drop.id)).toMatchObject({ current_version: 3, amount_minor_units: '2500' }); expect(corrections).toBe(2);
    await info.attach('read-recovery.json', { body: JSON.stringify({ corrections, head: await f.head(drop.id) }), contentType: 'application/json' });
  } finally { await f.close(); }
});

test('FE03-MAND-QA-01 late refreshed authority cannot replace record, location or revoked access', async ({ browser }) => {
  const f = await fixture(browser); const { page } = f;
  let release = () => {};
  const hold = async (path: string) => {
    let captured = () => {};
    const ready = new Promise<void>(resolve => { captured = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    await page.route(url => url.pathname === path, async route => { const response = await route.fetch(); expect(response.status()).toBe(200); captured(); await held; await route.fulfill({ response }); });
    return ready;
  };
  try {
    const [one, two, other] = [await f.create(f.a, '1234'), await f.create(f.a, '789'), await f.create(f.b, '456')];
    await f.navigate(); await list(page).getByRole('button').filter({ hasText: '12.34' }).click(); await expect(correction(page)).toBeVisible();
    const firstReady = hold(f.path(f.a, one.id)); await f.save(one.id, '24.50'); await firstReady;
    await list(page).getByRole('button').filter({ hasText: '7.89' }).click(); await expect(correction(page).locator('input[name=amount]')).toHaveValue('7.89');
    release(); await page.waitForLoadState('networkidle'); await expect(correction(page).locator('input[name=amount]')).toHaveValue('7.89');
    await page.unrouteAll({ behavior: 'wait' });
    const secondReady = hold(f.path(f.a, two.id)); await f.save(two.id, '8.00'); await secondReady;
    await page.getByLabel('Location', { exact: true }).selectOption(f.b); await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`location=${f.b}`));
    await list(page).getByRole('button').filter({ hasText: '4.56' }).click(); await expect(correction(page).locator('input[name=amount]')).toHaveValue('4.56');
    release(); await page.waitForLoadState('networkidle'); await expect(correction(page).locator('input[name=amount]')).toHaveValue('4.56');
    const thirdReady = hold(f.path(f.b, other.id)); await f.save(other.id, '5.00'); await thirdReady;
    const assignmentId = f.manager.employeeLocationIds[1]; if (!assignmentId) throw Error('Missing B assignment');
    await changeLocationAssignment(f.pool, { tenantId: f.target.tenantId, actorUserId: f.target.owner.userId, assignmentId, role: 'manager', status: 'inactive', activeFrom: '2020-01-01', expectedVersion: 1, idempotencyKey: randomUUID() });
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(detail(page)).toHaveCount(0);
    release(); await page.waitForLoadState('networkidle'); await expect(detail(page)).toHaveCount(0); await expect(correction(page)).toHaveCount(0); await expect(cancellation(page)).toHaveCount(0);
  } finally { release(); await f.close(); }
});
