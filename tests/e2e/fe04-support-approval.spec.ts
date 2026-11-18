import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import * as db from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

const origin = 'http://localhost:3100';
const readHeaders = { origin, 'sec-fetch-site': 'same-origin' };
const pattern = '**/administration/discovery?kind=permission_grant&limit=50';
const supportGroup = (page: Page) => page.getByRole('dialog', { name: 'Manage access' }).locator('details').filter({ has: page.locator('summary').filter({ hasText: /^Support approval$/u }) });
const grantCard = (page: Page) => supportGroup(page).locator('.owner-grant').filter({ has: page.getByText('Approve', { exact: true }) });
async function fixture() {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Independent sensitive delegation');
  const person = await createTenantActor(pool, target, 'partner', [], 'Independent delegated partner');
  if (!person.membershipId) throw Error('Partner membership absent');
  const grantId = await db.delegatePermission(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectMembershipId: person.membershipId,
    grant: { locationId: null, feature: 'support_grants', actions: ['approve'], fields: ['*'], canDelegate: false }, idempotencyKey: randomUUID() });
  return { pool, inspect, target, person, grantId };
}
async function openPerson(page: Page, location: string) {
  await page.goto(`/administration?location=${location}&view=people`);
  await page.getByRole('row').filter({ hasText: 'Independent delegated partner' }).getByRole('button', { name: 'Manage access' }).click();
  await expect(page.getByRole('dialog', { name: 'Manage access' }).getByRole('button', { name: 'Review assignment', exact: true })).toBeEnabled();
}

test('FE04-QA-01 exact partner support approval projection and selective revoke preserve every other grant', async ({ browser }, info) => {
  test.setTimeout(60_000);
  const f = await fixture(), context = await actorContext(browser, f.target.owner), page = await context.newPage();
  try {
    await openPerson(page, f.target.locations[0]);
    const response = await page.request.get('/api/v1/administration/discovery?kind=permission_grant&limit=50', { headers: readHeaders });
    expect(response.status()).toBe(200); const discovery = await response.json() as { items: Record<string, unknown>[]; next_cursor: string | null };
    expect(discovery.next_cursor).toBeNull(); expect(discovery.items.find(row => row.id === f.grantId)).toMatchObject({ feature: 'support_grants', actions: ['approve'], fields: ['*'], can_delegate: false, location_id: null, revoked_at: null, version: 1 });
    const before = (await f.inspect.query('SELECT * FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 ORDER BY id', [f.target.tenantId, f.person.membershipId])).rows;
    const panel = page.getByRole('dialog', { name: 'Manage access' });
    if (process.env.FE04_SUPPORT_BASELINE === '1') {
      const disclosures = await panel.locator('summary').allTextContents(); expect(disclosures.some(label => /support/iu.test(label))).toBe(false);
      writeFileSync(info.outputPath('baseline.json'), JSON.stringify({ grantId: f.grantId, discovery, persisted: before.find(row => row.id === f.grantId), disclosures }, null, 2));
      await page.screenshot({ path: info.outputPath('baseline-omission.png') }); return;
    }
    await expect(supportGroup(page)).toHaveCount(1); await supportGroup(page).locator('summary').click();
    await expect(supportGroup(page)).toContainText('does not itself activate a temporary support-access session');
    await expect(grantCard(page)).toHaveCount(1); await expect(grantCard(page)).toContainText('Cannot delegate'); await expect(grantCard(page)).toContainText('Business-wide');
    await expect(panel.locator('summary').filter({ hasText: /^Permission delegation$/u })).toHaveCount(1);
    await page.screenshot({ path: info.outputPath('support-approval-desktop.png') });
    await page.setViewportSize({ width: 390, height: 900 }); await grantCard(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: info.outputPath('support-approval-mobile.png') });
    await grantCard(page).getByRole('button', { name: 'Review revocation' }).click();
    await expect(panel.getByRole('region', { name: 'Review changes' })).toContainText('Revoke this Support approval grant (business-wide)');
    const saved = page.waitForResponse(value => value.url().endsWith(`/permission-grants/${f.grantId}/revoke`) && value.request().method() === 'POST');
    await panel.getByRole('button', { name: 'Save reviewed change' }).click(); const result = await saved; expect(result.status()).toBe(200); expect(result.request().postDataJSON()).toEqual({ expectedVersion: 1 });
    await expect(panel.getByRole('status').filter({ hasText: 'Change saved. Review refreshed authority' })).toBeVisible();
    await expect(grantCard(page)).toContainText('Revoked'); await expect(grantCard(page).getByRole('button', { name: 'Review revocation' })).toHaveCount(0);
    const after = (await f.inspect.query('SELECT * FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 ORDER BY id', [f.target.tenantId, f.person.membershipId])).rows;
    expect(after.filter(row => row.id !== f.grantId)).toEqual(before.filter(row => row.id !== f.grantId)); expect(after.find(row => row.id === f.grantId)).toMatchObject({ version: 2 }); expect(after.find(row => row.id === f.grantId)?.revoked_at).not.toBeNull();
    await page.reload(); await page.getByRole('row').filter({ hasText: 'Independent delegated partner' }).getByRole('button', { name: 'Manage access' }).click(); await supportGroup(page).locator('summary').click(); await expect(grantCard(page)).toContainText('Revoked');
    writeFileSync(info.outputPath('selective-revoke.json'), JSON.stringify({ grantId: f.grantId, before, after, requestBody: result.request().postDataJSON() }, null, 2));
  } finally { await context.close(); await f.pool.end(); await f.inspect.end(); }
});

test('FE04-QA-01 failed revoke and committed revoke with failed readback never report complete success', async ({ browser }, info) => {
  const f = await fixture(), context = await actorContext(browser, f.target.owner), page = await context.newPage();
  try {
    await openPerson(page, f.target.locations[0]); await supportGroup(page).locator('summary').click();
    const panel = page.getByRole('dialog', { name: 'Manage access' }); let commands = 0;
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith(`/permission-grants/${f.grantId}/revoke`)) commands++; });
    await grantCard(page).getByRole('button', { name: 'Review revocation' }).click();
    await page.route(`**/permission-grants/${f.grantId}/revoke`, route => route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } }), { times: 1 });
    await panel.getByRole('button', { name: 'Save reviewed change' }).click(); await expect(panel.getByRole('status').filter({ hasText: 'Command not confirmed.' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toBeDisabled(); expect(commands).toBe(1);
    expect((await f.inspect.query('SELECT version,revoked_at FROM bm.permission_grants WHERE id=$1', [f.grantId])).rows).toEqual([{ version: 1, revoked_at: null }]);
    await panel.getByRole('button', { name: 'Refresh current access' }).click(); await expect(grantCard(page).getByRole('button', { name: 'Review revocation' })).toBeEnabled();
    await grantCard(page).getByRole('button', { name: 'Review revocation' }).click();
    await page.route(pattern, route => route.fulfill({ status: 503, json: { error: 'UNAVAILABLE' } }), { times: 1 });
    const saved = page.waitForResponse(value => value.url().endsWith(`/permission-grants/${f.grantId}/revoke`) && value.request().method() === 'POST'); await panel.getByRole('button', { name: 'Save reviewed change' }).click(); expect((await saved).status()).toBe(200);
    await expect(panel.getByRole('status').filter({ hasText: 'command saved, but readback failed' })).toBeVisible(); await expect(panel.getByRole('status').filter({ hasText: 'Change saved. Review refreshed authority' })).toHaveCount(0); expect(commands).toBe(2);
    await expect(panel.getByRole('button', { name: 'Save reviewed change' })).toHaveCount(0); await expect(grantCard(page).getByRole('button', { name: 'Review revocation' })).toBeDisabled();
    const persisted = (await f.inspect.query('SELECT version,revoked_at FROM bm.permission_grants WHERE id=$1', [f.grantId])).rows[0]; expect(persisted?.version).toBe(2); expect(persisted?.revoked_at).not.toBeNull();
    await panel.getByRole('button', { name: 'Refresh current access' }).click(); await expect(grantCard(page)).toContainText('Revoked'); await expect(grantCard(page).getByRole('button', { name: 'Review revocation' })).toHaveCount(0); expect(commands).toBe(2);
    writeFileSync(info.outputPath('failure-recovery.json'), JSON.stringify({ commands, persisted }, null, 2));
  } finally { await context.close(); await f.pool.end(); await f.inspect.end(); }
});

test('FE04-QA-01 unauthorized manager and bounded partner cannot revoke support approval permission', async ({ browser }) => {
  const f = await fixture(), manager = await createTenantActor(f.pool, f.target, 'manager', [f.target.locations[0]], 'Unauthorized manager');
  const partner = await createTenantActor(f.pool, f.target, 'partner', [], 'Bounded partner');
  if (!partner.membershipId) throw Error('Partner membership absent');
  const originals = await f.inspect.query('SELECT id,version FROM bm.permission_grants WHERE membership_id=$1 AND revoked_at IS NULL', [partner.membershipId]);
  for (const grant of originals.rows) await db.revokePermission(f.pool, { tenantId: f.target.tenantId, actorUserId: f.target.owner.userId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
  await db.delegatePermission(f.pool, { tenantId: f.target.tenantId, actorUserId: f.target.owner.userId, subjectMembershipId: partner.membershipId, grant: { locationId: null, feature: 'about', actions: ['view'], fields: ['*'], canDelegate: false }, idempotencyKey: randomUUID() });
  try {
    for (const actor of [manager, partner]) {
      const context = await actorContext(browser, actor), page = await context.newPage();
      try { await page.goto(`/administration?location=${f.target.locations[0]}&view=people`);
        // Owner, 17-18 Nov 2026: managers manage the people at their stores (Manage access on their rows), so only the
        // bounded partner must see no Manage access; neither may revoke the support approval permission.
        if (actor === partner) await expect(page.getByRole('button', { name: 'Manage access' })).toHaveCount(0);
        const response = await context.request.post(`/api/v1/permission-grants/${f.grantId}/revoke`, { headers: { ...readHeaders, 'idempotency-key': randomUUID() }, data: { expectedVersion: 1 } }); expect(response.status()).toBe(403);
      } finally { await context.close(); }
    }
    expect((await f.inspect.query('SELECT version,revoked_at FROM bm.permission_grants WHERE id=$1', [f.grantId])).rows).toEqual([{ version: 1, revoked_at: null }]);
  } finally { await f.pool.end(); await f.inspect.end(); }
});

test('FE04-QA-01 delayed old grant read cannot resurrect revoked support approval or cross person/location', async ({ browser }) => {
  const f = await fixture(), other = await createTenantActor(f.pool, f.target, 'partner', [], 'Other scoped partner'), context = await actorContext(browser, f.target.owner), page = await context.newPage();
  let release: () => void = () => {}; const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await openPerson(page, f.target.locations[0]); await supportGroup(page).locator('summary').click(); const panel = page.getByRole('dialog', { name: 'Manage access' });
    let held: () => void = () => {}, delivered: () => void = () => {}; const reached = new Promise<void>(resolve => { held = resolve; }), completed = new Promise<void>(resolve => { delivered = resolve; }); let intercepted = 0;
    await page.route(pattern, async route => { intercepted++; if (intercepted === 1) { const response = await route.fetch({ headers: { ...route.request().headers(), ...readHeaders } }); expect(response.status()).toBe(200); held(); await gate; await route.fulfill({ response }); delivered(); } else await route.continue(); });
    await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await reached;
    await db.revokePermission(f.pool, { tenantId: f.target.tenantId, actorUserId: f.target.owner.userId, grantId: f.grantId, expectedVersion: 1, idempotencyKey: randomUUID() });
    await panel.getByRole('button', { name: 'Refresh current access' }).click(); await expect(grantCard(page)).toContainText('Revoked'); release(); await completed; await expect(grantCard(page).getByRole('button', { name: 'Review revocation' })).toHaveCount(0);
    await panel.getByRole('combobox', { name: 'Selected location', exact: true }).selectOption(f.target.locations[1]); await expect(grantCard(page)).toContainText('Revoked'); await page.keyboard.press('Escape');
    await page.getByRole('row').filter({ hasText: 'Other scoped partner' }).getByRole('button', { name: 'Manage access' }).click(); await expect(page.getByRole('dialog', { name: 'Manage access' })).toContainText('Other scoped partner'); await expect(grantCard(page)).toHaveCount(0);
    expect((await f.inspect.query('SELECT membership_id,version FROM bm.permission_grants WHERE id=$1', [f.grantId])).rows).toEqual([{ membership_id: f.person.membershipId, version: 2 }]); expect(other.membershipId).not.toBe(f.person.membershipId);
  } finally { release(); await context.close(); await f.pool.end(); await f.inspect.end(); }
});
