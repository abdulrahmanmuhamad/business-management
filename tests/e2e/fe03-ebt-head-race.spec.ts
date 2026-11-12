import { randomUUID } from 'node:crypto';
import { expect, test, type Page, type Browser } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion, delegatePermission } from '@bm/database';
import { required } from '../support/required-value';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool, withInspectionTenant } from './bm013-http-helpers';

const reads = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const writes = () => ({ ...mutationHeaders(randomUUID()), 'sec-fetch-site': 'same-origin' });
const historyButton = (page: Page, index = 1) => page.getByRole('button', { name: `View EBT history for Shift ${index}`, exact: true });
const cancelButton = (page: Page) => page.getByRole('button', { name: 'Cancel EBT contribution', exact: true });
async function fixture(browser: Browser) {
  const pool = runtimePool(), sql = inspectionPool(), target = await createHttpTenant(pool, 'qa02-ebt');
  const [a, b] = target.locations, date = new Date().toISOString().slice(0, 10);
  const manager = await createTenantActor(pool, target, 'manager', [a, b], 'qa02-manager');
  const employee = await createTenantActor(pool, target, 'employee', [a, b], 'qa02-shift');
  const ctx = await actorContext(browser, manager), page = await ctx.newPage();
  const root = (location = a) => `/api/v1/locations/${location}/ebt`;
  for (const [index, locationId] of [a, b].entries()) {
    await delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: required(manager.membershipId),
      grant: { locationId, feature: 'operations', actions: ['view', 'create', 'edit', 'cancel', 'manage_settings'], fields: ['operations.*'], canDelegate: false }, idempotencyKey: randomUUID() });
    // One person cannot work two shifts at the same time (D-49): location B's shifts sit right after A's, on the same day.
    const now = Math.floor(Date.now() / 1000) * 1000, dayStart = Date.parse(`${date}T00:00:00Z`), dayEnd = dayStart + 86_400_000;
    const aStart = Math.max(now - 1_800_000, dayStart), aEnd = Math.min(now + 1_800_000, dayEnd - 60_000);
    const start = new Date(index === 0 ? aStart : aEnd), end = new Date(index === 0 ? aEnd : Math.min(aEnd + 1_800_000, dayEnd));
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Focused EBT shifts', idempotencyKey: randomUUID() });
    await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
      assignments: [manager, employee].map(actor => ({ employeeLocationId: required(actor.employeeLocationIds[index]), localDate: date,
        localStartAt: start.toISOString().slice(0, 19), localEndAt: end.toISOString().slice(0, 19), resolvedStartAt: start.toISOString(), resolvedEndAt: end.toISOString(),
        startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false })), idempotencyKey: randomUUID() });
    expect((await ctx.request.post(`${root(locationId)}/settings`, { headers: writes(), data: { expected_version: 0, enabled: true } })).status()).toBe(200);
  }
  const navigate = async () => { await page.goto(`/operations?location=${a}&module=ebt`); await expect(page.getByRole('heading', { name: 'EBT', exact: true })).toBeVisible(); await page.waitForLoadState('networkidle'); };
  const create = async (location: string, index: number, units: string) => {
    const day = await (await ctx.request.get(`${root(location)}?business_date=${date}`, { headers: reads })).json();
    const response = await ctx.request.post(`${root(location)}/contributions`, { headers: writes(), data: { business_date: date, shift_assignment_id: day.shifts[index].shift_assignment_id, amount: { currency: 'USD', minor_units: units } } });
    expect(response.status()).toBe(201); return await response.json() as { id: string };
  };
  const correct = async (id: string) => {
    await page.getByLabel('Correct EBT amount', { exact: true }).fill('10.02'); await page.getByLabel('Correction reason', { exact: true }).fill('Focused correction');
    const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/contributions/${id}/corrections`));
    await page.getByRole('button', { name: 'Save EBT correction', exact: true }).click(); const result = await response; expect(result.status()).toBe(200);
  };
  const sqlRecord = (id: string) => withInspectionTenant(sql, target.tenantId, async client => (await client.query(`SELECT c.version,c.status,c.original_membership_id,c.first_saved_at,
    jsonb_agg(jsonb_build_object('version',r.version,'status',r.status,'minor_units',r.minor_units::text) ORDER BY r.version) AS revisions
    FROM bm.ebt_contributions c JOIN bm.ebt_revisions r ON r.tenant_id=c.tenant_id AND r.contribution_id=c.id
    WHERE c.tenant_id=$1 AND c.id=$2 GROUP BY c.tenant_id,c.id`, [target.tenantId, id])).rows[0]);
  return { pool, sql, ctx, page, a, b, date, root, manager, navigate, create, correct, sqlRecord,
    close: async () => { await page.unrouteAll({ behavior: 'wait' }); await ctx.close(); await pool.end(); await sql.end(); } };
}

test('FE03-MAND-QA-02 correction day refresh cannot be invalidated by opening history', async ({ browser }, info) => {
  const f = await fixture(browser), { page } = f; let release = () => {};
  try {
    await f.navigate(); await page.getByLabel('EBT amount for Shift 1', { exact: true }).fill('10.01');
    const created = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `${f.root()}/contributions`);
    await page.getByRole('button', { name: 'Save EBT for Shift 1', exact: true }).click(); const createResponse = await created; expect(createResponse.status()).toBe(201); const original = await createResponse.json();
    await expect(page.getByText('EBT subtotal: USD 10.01', { exact: true })).toBeVisible();
    await historyButton(page).click(); await page.getByLabel('Correct EBT amount', { exact: true }).waitFor();
    let captured = () => {}; const ready = new Promise<void>(resolve => { captured = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    await page.route(url => url.pathname === f.root(), async route => { const response = await route.fetch({ headers: { ...route.request().headers(), ...reads } }); expect(response.status()).toBe(200);
      expect((await response.json()).contributions.find((c: { id: string }) => c.id === original.id).version).toBe(2); captured(); await held; await route.fulfill({ response }); });
    await f.correct(original.id); await ready;
    await historyButton(page).click(); await expect(page.getByText('Revision 2 · active', { exact: true })).toBeVisible();
    if (process.env.FE03_EBT_BASELINE !== '1') await expect(cancelButton(page)).toBeDisabled();
    release(); await page.waitForLoadState('networkidle'); await page.unrouteAll({ behavior: 'wait' });
    const baseline = process.env.FE03_EBT_BASELINE === '1';
    await expect(page.getByText(`EBT subtotal: USD ${baseline ? '10.01' : '10.02'}`, { exact: true })).toBeVisible();
    if (!baseline) await expect(page.getByText('Current contribution version: 2', { exact: true })).toBeVisible();
    await page.getByLabel('Cancellation reason', { exact: true }).fill('Explicit cancellation');
    let cancellations = 0; page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith(`/contributions/${original.id}/cancellation`)) cancellations++; });
    const cancelled = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/contributions/${original.id}/cancellation`));
    await cancelButton(page).click(); const response = await cancelled;
    expect(response.request().postDataJSON().expected_version).toBe(baseline ? 1 : 2); expect(response.status()).toBe(baseline ? 409 : 200);
    expect(cancellations).toBe(1); const sql = await f.sqlRecord(original.id);
    expect(sql).toMatchObject({ version: baseline ? 2 : 3, status: baseline ? 'active' : 'cancelled', original_membership_id: f.manager.membershipId });
    expect(sql.revisions).toHaveLength(baseline ? 2 : 3);
    await info.attach('ordered-ebt-race.json', { body: JSON.stringify({ baseline, original, cancellation: { status: response.status(), body: response.request().postDataJSON() }, sql }, null, 2), contentType: 'application/json' });
  } finally { release(); await f.close(); }
});

test('FE03-MAND-QA-02 genuine later conflict refreshes displayed head without retrying cancellation', async ({ browser }, info) => {
  const f = await fixture(browser), { page } = f;
  try {
    const record = await f.create(f.a, 0, '1001'); await f.navigate(); await historyButton(page).click(); await f.correct(record.id);
    await expect(page.getByText('EBT subtotal: USD 10.02', { exact: true })).toBeVisible(); await historyButton(page).click();
    await expect(page.getByText('Current contribution version: 2', { exact: true })).toBeVisible();
    const competing = await f.ctx.request.post(`${f.root()}/contributions/${record.id}/corrections`, { headers: writes(), data: { expected_version: 2, amount: { currency: 'USD', minor_units: '1003' }, reason: 'Real competing edit' } }); expect(competing.status()).toBe(200);
    const before = await f.sqlRecord(record.id), versions: number[] = [];
    page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith(`/contributions/${record.id}/cancellation`)) versions.push(r.postDataJSON().expected_version); });
    await page.getByLabel('Cancellation reason', { exact: true }).fill('Retained cancellation proposal');
    const conflict = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/contributions/${record.id}/cancellation`));
    await cancelButton(page).click(); expect((await conflict).status()).toBe(409);
    await expect(page.getByText('This contribution changed. Your values are retained; review the current version before saving again.', { exact: true })).toBeVisible();
    await expect(page.getByText('Current contribution version: 3', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Cancellation reason', { exact: true })).toHaveValue('Retained cancellation proposal');
    expect(versions).toEqual([2]); expect(await f.sqlRecord(record.id)).toEqual(before);
    const cancelled = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/contributions/${record.id}/cancellation`));
    await cancelButton(page).click(); expect((await cancelled).status()).toBe(200); expect(versions).toEqual([2, 3]);
    const sql = await f.sqlRecord(record.id); expect(sql).toMatchObject({ version: 4, status: 'cancelled' });
    expect(sql.revisions.filter((r: { status: string }) => r.status === 'cancelled')).toHaveLength(1);
    await info.attach('ebt-conflict.json', { body: JSON.stringify({ versions, before, sql }), contentType: 'application/json' });
  } finally { await f.close(); }
});

test('FE03-MAND-QA-02 late head and history responses cannot replace another record or location', async ({ browser }) => {
  const f = await fixture(browser), { page } = f; let release = () => {};
  const hold = (path: string) => {
    let captured = () => {}; const ready = new Promise<void>(resolve => { captured = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const registered = page.route(url => url.pathname === path, async route => { const response = await route.fetch({ headers: { ...route.request().headers(), ...reads } }); expect(response.status()).toBe(200); captured(); await held; await route.fulfill({ response }); });
    return { ready, registered };
  };
  try {
    const one = await f.create(f.a, 0, '1001'), two = await f.create(f.a, 1, '2002'), other = await f.create(f.b, 0, '3003');
    await f.navigate();
    const history = hold(`${f.root()}/contributions/${one.id}/revisions`); await history.registered; await historyButton(page).click(); await history.ready;
    await historyButton(page, 2).click(); await expect(page.getByText('Current contribution version: 1', { exact: true })).toBeVisible();
    release(); await page.waitForLoadState('networkidle');
    await page.getByLabel('Cancellation reason', { exact: true }).fill('Chosen record only');
    const cancellation = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/cancellation'));
    await cancelButton(page).click(); const result = await cancellation; expect(result.url()).toContain(two.id); expect(result.status()).toBe(200);
    await page.unrouteAll({ behavior: 'wait' });
    const head = hold(`${f.root()}/contributions/${one.id}`); await head.registered; await historyButton(page).click(); await head.ready;
    await page.getByLabel('Location', { exact: true }).selectOption(f.b); await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`location=${f.b}`)); await historyButton(page).click();
    await expect(page.getByText('EBT subtotal: USD 30.03', { exact: true })).toBeVisible(); await expect(page.getByText('Current contribution version: 1', { exact: true })).toBeVisible();
    release(); await page.waitForLoadState('networkidle');
    await page.getByLabel('Cancellation reason', { exact: true }).fill('Current location only');
    const cancelOther = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/cancellation'));
    await cancelButton(page).click(); const current = await cancelOther; expect(current.url()).toContain(other.id); expect(current.status()).toBe(200);
    expect(await f.sqlRecord(one.id)).toMatchObject({ version: 1, status: 'active' });
  } finally { release(); await f.close(); }
});
