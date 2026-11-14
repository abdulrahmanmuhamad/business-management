import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import * as db from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, createSupportActor, grantPermission, inspectionPool, mutationHeaders, runtimePool } from './bm013-http-helpers.js';

async function settled(page: Page, url: string, action: () => Promise<unknown>, method = 'GET', status = 200) {
  const response = page.waitForResponse(r => r.url().endsWith(url) && r.request().method() === method);
  await action(); const result = await response; expect(result.status(), await result.text()).toBe(status); await result.finished();
}
const date = () => new Date().toISOString().slice(0, 10);
const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
for (const width of [1280, 390]) {
  test(`BM-025B owner persisted settings, calendar history, modules, Fuel and keyboard at ${width}px`, async ({ browser }, info) => {
    const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'Synthetic BM025B owner');
    const context = await actorContext(browser, f.owner), loc = f.locations[0], root = `/api/v1/locations/${loc}/settings`;
    try {
      const historicalDate = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
      await db.createSafeDrop(pool, { sessionId: f.owner.sessionId, locationId: loc, occurredAt: `${historicalDate}T12:00:00Z`, category: 'Reg Safe', amount: { currency: 'USD', minorUnits: '1234' }, pncMachineId: null, idempotencyKey: randomUUID() });
      const history = async () => (await inspect.query('SELECT to_jsonb(d) AS snapshot FROM bm.business_days d WHERE tenant_id=$1 AND location_id=$2 ORDER BY id', [f.tenantId, loc])).rows;
      const before = await history(); expect(before.length).toBeGreaterThan(0);
      const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
      const restaurantRead = page.waitForResponse(response => response.url().includes(`/locations/${f.locations[2]}/dashboard-period?from_date=`));
      await page.goto('/?location=all');
      await expect(page.getByRole('button', { name: 'Refresh overview', exact: true })).toBeEnabled();
      await expect(page.getByRole('heading', { name: 'The whole business. One clear view.' })).toBeVisible();
      const restaurant = page.getByRole('row').filter({ hasText: 'Synthetic BM025B owner location C' });
      await expect(restaurant).toContainText('Restaurant');
      // Assert every daily item from the real bounded restaurant period response.
      const restaurantResponse = await restaurantRead; expect(restaurantResponse.status()).toBe(200);
      const restaurantDay = await restaurantResponse.json();
      expect(restaurantDay.items.length).toBeGreaterThan(0); expect(restaurantDay.items.every((day: {fuel:{state:string}}) => day.fuel.state === 'not_applicable')).toBe(true);
      await page.screenshot({ path: info.outputPath(`owner-dashboard-${width}.png`), fullPage: true });
      await settled(page, root, () => page.goto(`/settings?location=${loc}`));
      await page.getByLabel('Location name', { exact: true }).fill('Synthetic BM025B renamed');
      await page.getByLabel('Business day cutoff', { exact: true }).fill('01:30');
      await page.getByRole('button', { name: 'Review & save settings', exact: true }).focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
      await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toBeFocused();
      expect(await page.getByRole('button', { name: 'Review & save settings', exact: true }).evaluate(e => getComputedStyle(e).outlineStyle)).not.toBe('none');
      await settled(page, root, () => page.keyboard.press('Enter'), 'PATCH');
      await expect(page.getByText('Settings saved and verified from the server. Historical records are preserved.')).toBeVisible();
      const stored = await (await context.request.get(root, { headers })).json(); expect(stored).toMatchObject({ name: 'Synthetic BM025B renamed', business_day_cutoff: '01:30', currency: 'USD', currency_precision: 2 }); expect(await history()).toEqual(before);
      await settled(page, root, () => page.reload()); await expect(page.getByLabel('Location name', { exact: true })).toHaveValue('Synthetic BM025B renamed');
      const version = stored.version;
      for (const fields of [{ currency: 'EUR' }, { currency_precision: 0 }]) expect((await context.request.patch(root, { headers: mutationHeaders(), data: { expected_version: version, ...fields } })).status()).toBe(400);
      expect(await (await context.request.get(root, { headers })).json()).toEqual(stored); expect(await history()).toEqual(before);
      const ebt = `/api/v1/locations/${loc}/ebt/settings`; await page.getByLabel('Enable EBT', { exact: true }).check();
      await settled(page, ebt, () => page.getByRole('button', { name: 'Save EBT module', exact: true }).click(), 'POST');
      expect(await (await context.request.get(ebt, { headers })).json()).toMatchObject({ enabled: true });
      // Fuel setup (owner, 13 Nov 2026): Regular and Premium always on, Diesel optional, Mid grade split, a size per tank.
      const setup = page.locator('form#fuel-setup');
      await setup.getByLabel('Regular tank size', { exact: true }).fill('12,000');
      await setup.getByLabel('Diesel', { exact: true }).check();
      await setup.getByLabel('Diesel tank size', { exact: true }).fill('8,000');
      await setup.getByLabel(/sells Mid grade but has no Mid grade tank/u).check();
      await expect(setup.getByText('Regular +200 gal, Premium +100 gal')).toBeVisible();
      await settled(page, `/api/v1/locations/${loc}/fuel-ledger/settings`, () => setup.getByRole('button', { name: 'Save fuel setup', exact: true }).click(), 'PUT', 200);
      const ledger = await (await context.request.get(`/api/v1/locations/${loc}/fuel-ledger?through=2026-01-01`, { headers })).json();
      expect(ledger.settings).toMatchObject({ version: 1, diesel_enabled: true, mid_mode: 'split', capacities: { regular: 12000, diesel: 8000 } });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await page.evaluate(() => window.scrollTo(0, 0)); await page.screenshot({ path: info.outputPath(`owner-settings-${width}.png`), fullPage: true });
      await page.goto(`/operations?location=${loc}&date=${historicalDate}&module=cash`); await expect(page.getByText('USD 12.34', { exact: true }).first()).toBeVisible();
    } finally { await context.close(); await pool.end(); await inspect.end(); }
  });
}

test('BM-025B settings conflict, retained proposal, uncertain committed save and duplicate prevention', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'Synthetic BM025B conflict'), context = await actorContext(browser, f.owner);
  const root = `/api/v1/locations/${f.locations[0]}/settings`;
  try {
    const page = await context.newPage(); await settled(page, root, () => page.goto(`/settings?location=${f.locations[0]}`));
    await page.getByLabel('Location name', { exact: true }).fill('My retained proposal');
    const initial = await (await context.request.get(root, { headers })).json();
    expect((await context.request.patch(root, { headers: mutationHeaders(), data: { expected_version: initial.version, name: 'Another editor' } })).status()).toBe(200);
    await settled(page, root, () => page.getByRole('button', { name: 'Review & save settings', exact: true }).click(), 'PATCH', 409);
    await expect(page.getByLabel('Location name', { exact: true })).toHaveValue('My retained proposal'); await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toBeDisabled();
    await settled(page, root, () => page.getByRole('button', { name: 'Reload current settings', exact: true }).click());
    await expect(page.getByRole('heading', { name: 'About Another editor', exact: true })).toBeVisible(); await expect(page.getByLabel('Location name', { exact: true })).toHaveValue('My retained proposal');
    let count = 0; const keys: (string | undefined)[] = []; const payloads: string[] = [];
    await page.route(`**${root}`, async route => {
      if (route.request().method() !== 'PATCH') return route.continue();
      count++; keys.push(route.request().headers()['idempotency-key']); payloads.push(route.request().postData() ?? '');
      const actual = await route.fetch(); if (count === 1) return route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }); return route.fulfill({ response: actual });
    });
    const before = Number((await inspect.query('SELECT count(*) FROM bm.location_settings_revisions WHERE tenant_id=$1', [f.tenantId])).rows[0]?.count);
    await settled(page, root, async () => { await page.getByRole('button', { name: 'Review & save settings', exact: true }).dblclick(); }, 'PATCH', 503);
    await expect(page.getByRole('button', { name: 'Retry same save', exact: true })).toBeEnabled(); await expect(page.getByLabel('Location name', { exact: true })).toHaveAttribute('readonly', '');
    expect(count).toBe(1);
    await settled(page, root, () => page.getByRole('button', { name: 'Retry same save', exact: true }).click(), 'PATCH');
    await expect(page.getByText('Settings saved and verified from the server. Historical records are preserved.')).toBeVisible(); expect(keys[1]).toBe(keys[0]); expect(payloads[1]).toBe(payloads[0]);
    expect(Number((await inspect.query('SELECT count(*) FROM bm.location_settings_revisions WHERE tenant_id=$1', [f.tenantId])).rows[0]?.count)).toBe(before + 1);
    expect(await (await context.request.get(root, { headers })).json()).toMatchObject({ name: 'My retained proposal' });
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('BM-025B transient reads, date/location/navigation races and authoritative dashboard loss', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'Synthetic BM025B recovery');
  const employee = await createTenantActor(pool, f, 'manager', [f.locations[0], f.locations[1]], 'Synthetic BM025B recovery manager');
  for (const locationId of f.locations.slice(0, 2)) await grantPermission(pool, f, employee, locationId, 'operations', ['view'], ['operations.*']);
  const context = await actorContext(browser, employee), loc = f.locations[0], endpoint = `/api/v1/locations/${loc}/dashboard?business_date=${date()}`;
  try {
    const page = await context.newPage();
    const overviewAlerts = page.locator('main p[role=alert]').filter({ hasText: /^(Temporarily unavailable|Access denied or revoked)/u }); await settled(page, endpoint, () => page.goto(`/?location=${loc}`));
    await page.route(`**${endpoint}`, route => route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } }), { times: 1 });
    await settled(page, endpoint, () => page.getByRole('button', { name: 'Refresh overview' }).click(), 'GET', 503);
    await expect(page.getByRole('region', { name: /location A overview/u })).toBeVisible(); await expect(overviewAlerts).toContainText('Temporarily unavailable');
    await settled(page, endpoint, () => page.getByRole('button', { name: 'Refresh overview' }).click()); await expect(overviewAlerts).toHaveCount(0);
    let release: () => void = () => {}; let started: () => void = () => {};
    const blocked = new Promise<void>(resolve => { release = resolve; }), triggered = new Promise<void>(resolve => { started = resolve; });
    await page.route('**/dashboard?business_date=2026-01-02', async route => { const response = await route.fetch(); started(); await blocked; await route.fulfill({ response }); }, { times: 1 });
    await page.getByLabel('Business date', { exact: true }).fill('2026-01-02'); await triggered;
    await settled(page, `/api/v1/locations/${loc}/dashboard?business_date=2026-01-03`, () => page.getByLabel('Business date', { exact: true }).fill('2026-01-03'));
    const oldSettled = page.waitForResponse(r => r.url().endsWith('/dashboard?business_date=2026-01-02')); release(); await (await oldSettled).finished();
    await expect(page.getByRole('region', { name: /location A overview/u })).toContainText('2026-01-03'); await expect(page.getByRole('region', { name: /location A overview/u })).not.toContainText('2026-01-02');
    let releaseLocation: () => void = () => {}; let locationStarted: () => void = () => {};
    const locationBlocked = new Promise<void>(resolve => { releaseLocation = resolve; }), locationTriggered = new Promise<void>(resolve => { locationStarted = resolve; });
    await page.route('**/dashboard?business_date=2026-01-04', async route => { const response = await route.fetch(); locationStarted(); await locationBlocked; await route.fulfill({ response }); }, { times: 1 });
    await page.getByLabel('Business date', { exact: true }).fill('2026-01-04'); await locationTriggered;
    await page.getByLabel('Location', { exact: true }).selectOption(f.locations[1]);
    await settled(page, `/api/v1/locations/${f.locations[1]}/dashboard?business_date=${date()}`, () => page.getByRole('button', { name: 'Apply', exact: true }).click()); releaseLocation();
    await expect(page.getByRole('region', { name: /location B overview/u })).toBeVisible(); await expect(page.getByRole('region', { name: /location A overview/u })).toHaveCount(0);
    await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND employee_membership_id=$2 AND location_id=$3", [f.tenantId, employee.membershipId, f.locations[1]]);
    await settled(page, `/api/v1/locations/${f.locations[1]}/dashboard?business_date=${date()}`, () => page.getByRole('button', { name: 'Refresh overview' }).click(), 'GET', 404);
    await expect(page.getByRole('region', { name: /location B overview/u })).toHaveCount(0); await expect(overviewAlerts).toContainText('Access denied or revoked');
    await page.goto(`/settings?location=${loc}`); await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toHaveCount(0);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('BM-025B delegated manager/partner fields stay local; employee has personal paths and no management controls', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'Synthetic BM025B roles');
  const actors = [await createTenantActor(pool, f, 'manager', [f.locations[0], f.locations[1]], 'Synthetic BM025B manager'), await createTenantActor(pool, f, 'partner', [], 'Synthetic BM025B partner')];
  const partner = actors[1];
  for (const grant of (await inspect.query('SELECT id,version FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND revoked_at IS NULL', [f.tenantId, partner?.membershipId])).rows) await db.revokePermission(pool, { tenantId: f.tenantId, actorUserId: f.owner.userId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
  for (const actor of actors) {
    await grantPermission(pool, f, actor, f.locations[0], 'operations', ['view'], ['operations.*']);
    for (const [locationId, actions] of [[f.locations[0], ['view', 'manage_settings']], [f.locations[1], ['view']]] as const) await db.delegatePermission(pool, { tenantId: f.tenantId, actorUserId: f.owner.userId, subjectMembershipId: actor.membershipId ?? '', grant: { locationId, feature: 'about', actions, fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], canDelegate: false }, idempotencyKey: randomUUID() });
  }
  const employee = await createTenantActor(pool, f, 'employee', [f.locations[0]], 'Synthetic BM025B employee');
  const contexts = await Promise.all([...actors, employee].map(actor => actorContext(browser, actor)));
  try {
    for (const context of contexts.slice(0, 2)) {
      const page = await context.newPage(); const a = `/api/v1/locations/${f.locations[0]}/settings`, b = `/api/v1/locations/${f.locations[1]}/settings`;
      await settled(page, a, () => page.goto(`/settings?location=${f.locations[0]}`)); await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toBeVisible();
      await settled(page, b, () => page.goto(`/settings?location=${f.locations[1]}`)); await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toHaveCount(0); await expect(page.getByLabel('Location name', { exact: true })).toHaveAttribute('readonly', '');
      const denied = await context.request.get(`/api/v1/locations/${f.locations[1]}/dashboard?business_date=${date()}`, { headers }); expect(denied.status()).toBe(404); expect(await denied.text()).not.toContain('subtotal');
    }
    const worker = contexts[2]; if (!worker) throw Error('Employee context missing');
    const page = await worker.newPage(); await page.goto(`/?location=${f.locations[0]}`);
    await expect(page.getByText('Operational source details', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Your next steps', exact: true })).toBeVisible();
    for (const path of ['/my-entries', '/schedule', '/pay']) await expect(page.locator(`main a[href="${path}"]`).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Location settings' })).toHaveCount(0); await expect(page.getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
    await page.goto(`/settings?location=${f.locations[0]}`); await expect(page.locator('p[role=alert]')).toContainText('Access denied or revoked'); await expect(page.getByRole('textbox')).toHaveCount(0);
  } finally { await Promise.all(contexts.map(c => c.close())); await pool.end(); await inspect.end(); }
});

for (const mode of ['READ_ONLY', 'FULL'] as const) test(`BM-025B ${mode} support scope and revocation revalidation; technical separation`, async ({ browser }, info) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, `Synthetic BM025B ${mode}`);
  const admin = await createSupportActor(pool, inspect, f, { label: `Synthetic BM025B ${mode}`, mode, actions: mode === 'FULL' ? ['view', 'settings'] : ['view'], recordTypes: ['operations', 'locations'], fields: ['operations.*', 'locations.settings', 'name', 'location_type', 'timezone', 'currency'] });
  const context = await actorContext(browser, admin);
  try {
    const page = await context.newPage(); await page.setViewportSize({ width: mode === 'FULL' ? 1280 : 390, height: 900 });
    await settled(page, `/api/v1/locations/${f.locations[0]}/settings`, () => page.goto(`/settings?location=${f.locations[0]}`));
    await expect(page.getByText(/Expires/u)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toHaveCount(mode === 'FULL' ? 1 : 0);
    await expect(page.getByRole('button', { name: /Approve|Extend|Revoke/u })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`support-${mode}.png`), fullPage: true });
    if (mode === 'FULL') {
      await page.getByLabel('Location name', { exact: true }).fill('Retained support proposal');
      const previousEvaluation = await page.locator('[data-support-evaluated-at]').getAttribute('data-support-evaluated-at');
      const validRevalidation = page.waitForResponse(r => new URL(r.url()).pathname === '/settings' && r.request().headers()['rsc'] === '1');
      await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await validRevalidation;
      await expect(page.locator('[data-support-evaluated-at]')).not.toHaveAttribute('data-support-evaluated-at', previousEvaluation ?? '');
      await expect(page.getByLabel('Location name', { exact: true })).toHaveValue('Retained support proposal');
      await expect(page.locator('[inert]')).toHaveCount(0);
    }
    await db.revokeSupportGrant(pool, { sessionId: f.owner.sessionId, grantId: admin.supportGrantId ?? '', expectedVersion: 1, idempotencyKey: randomUUID() });
    const refresh = page.waitForResponse(r => new URL(r.url()).pathname === '/settings' && r.request().headers()['rsc'] === '1');
    await page.evaluate(() => window.dispatchEvent(new Event('focus'))); await refresh;
    await expect(page).toHaveURL(/\/sign-in$/u); await expect(page.getByRole('heading', { name: 'Location settings' })).toHaveCount(0);
    await settled(page, '/api/v1/platform/health', () => page.goto('/platform')); await expect(page.getByText('Application: ready. Database: available.')).toBeVisible(); await expect(page.getByText(/location A/u)).toHaveCount(0);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});


test('BM-025B settings edit and read revocation clear proposals and protected fields', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'Synthetic BM025B authority'), loc = f.locations[0];
  const actor = await createTenantActor(pool, f, 'manager', [loc], 'Synthetic BM025B settings manager');
  const grant = await db.delegatePermission(pool, { tenantId: f.tenantId, actorUserId: f.owner.userId, subjectMembershipId: actor.membershipId ?? '', grant: { locationId: loc, feature: 'about', actions: ['view', 'manage_settings'], fields: ['locations.settings'], canDelegate: false }, idempotencyKey: randomUUID() });
  const context = await actorContext(browser, actor), url = `/api/v1/locations/${loc}/settings`;
  try {
    const page = await context.newPage(); await settled(page, url, () => page.goto(`/settings?location=${loc}`)); await page.getByLabel('Location name', { exact: true }).fill('Discard on edit loss');
    const version = Number((await inspect.query('SELECT version FROM bm.permission_grants WHERE id=$1 AND tenant_id=$2', [grant, f.tenantId])).rows[0]?.version);
    await db.revokePermission(pool, { tenantId: f.tenantId, actorUserId: f.owner.userId, grantId: grant, expectedVersion: version, idempotencyKey: randomUUID() });
    await settled(page, url, () => page.getByRole('button', { name: 'Reload current settings', exact: true }).click());
    await expect(page.getByRole('button', { name: 'Review & save settings', exact: true })).toHaveCount(0); await expect(page.getByLabel('Location name', { exact: true })).not.toHaveValue('Discard on edit loss'); await expect(page.getByLabel('Location name', { exact: true })).toHaveAttribute('readonly', '');
    for (const row of (await inspect.query("SELECT id,version FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND feature='about' AND revoked_at IS NULL", [f.tenantId, actor.membershipId])).rows) await db.revokePermission(pool, { tenantId: f.tenantId, actorUserId: f.owner.userId, grantId: row.id, expectedVersion: row.version, idempotencyKey: randomUUID() });
    await settled(page, url, () => page.getByRole('button', { name: 'Reload current settings', exact: true }).click(), 'GET', 404);
    await expect(page.getByRole('textbox')).toHaveCount(0); await expect(page.locator('p[role=alert]')).toContainText('Access denied or revoked');
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('BM-025B active support expires on the server and its timer removes protected content', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'Synthetic BM025B expiry');
  const admin = await createSupportActor(pool, inspect, f, { label: 'Synthetic BM025B timed administrator' });
  const startsAt = new Date(Date.now() - 60_000).toISOString(), endsAt = new Date(Date.now() + 8_000).toISOString();
  const scope = { mode: 'READ_ONLY' as const, actions: ['view'] as const, fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency'], recordTypes: ['locations'] as const, startsAt, endsAt };
  const requested = await db.requestSupportGrant(pool, { sessionId: admin.sessionId, administratorId: admin.userId, locationIds: [f.locations[0]], ...scope, idempotencyKey: randomUUID() });
  const approved = await db.approveOrExtendSupportGrant(pool, { sessionId: f.owner.sessionId, grantId: requested.id, expectedVersion: requested.version, ...scope, idempotencyKey: randomUUID() });
  await db.activateSupportGrantSession(pool, { sessionId: admin.sessionId, grantId: approved.id });
  const context = await actorContext(browser, admin);
  try {
    const page = await context.newPage(); await settled(page, `/api/v1/locations/${f.locations[0]}/settings`, () => page.goto(`/settings?location=${f.locations[0]}`));
    await expect(page.getByLabel('Location name', { exact: true })).toBeVisible();
    await page.waitForResponse(r => new URL(r.url()).pathname === '/settings' && r.request().headers()['rsc'] === '1');
    await expect(page).toHaveURL(/\/sign-in$/u); await expect(page.getByRole('textbox', { name: 'Location name', exact: true })).toHaveCount(0);
    expect((await context.request.get(`/api/v1/locations/${f.locations[0]}/settings`, { headers })).status()).toBe(401);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('BM-025B persisted genuine zero is distinct from missing and disabled sources', async ({ browser }) => {
  const pool = runtimePool(), inspect = inspectionPool(), f = await createHttpTenant(pool, 'Synthetic BM025B zero'), loc = f.locations[0];
  await createTenantActor(pool, f, 'employee', [loc], 'Synthetic BM025B zero employee'); const context = await actorContext(browser, f.owner);
  const supportActor = await createSupportActor(pool, inspect, f, { label: 'Synthetic zero source reviewer', mode: 'READ_ONLY', recordTypes: ['locations', 'operations'], actions: ['view'], fields: ['locations.settings', 'name', 'location_type', 'timezone', 'currency', 'operations.*'] });
  const supportContext = await actorContext(browser, supportActor);
  try {
    const root = `/api/v1/locations/${loc}/ebt`;
    const settings = await (await context.request.get(`${root}/settings`, { headers })).json();
    expect((await context.request.post(`${root}/settings`, { headers: mutationHeaders(), data: { expected_version: settings.version, enabled: true } })).status()).toBe(200);
    // EBT is entered per shift with a photo of the EBT slip (owner, 14 Nov 2026): a genuine $0.00 entry.
    const checksum = 'e'.repeat(64);
    const intake = await db.startEntryPhotoIntake(pool, { sessionId: f.owner.sessionId, locationId: loc, originalFilename: 'ebt.jpg', declaredMediaType: 'image/jpeg', declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
    await db.commitEntryPhotoContent(pool, { sessionId: f.owner.sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: 'image/jpeg', actualByteSize: 4, actualChecksumSha256: checksum, storageProvider: 'local-private', storageKey: `tenants/${f.tenantId}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
    const entries = `/api/v1/locations/${loc}/ebt-entries`;
    const created = await context.request.post(entries, { headers: mutationHeaders(), data: { business_date: date(), position: 0, amount_cents: 0, note: '', photos: [intake.id] } }); expect(created.status(), await created.text()).toBe(200);
    // Owner still creates/changes and verifies the authoritative source. The
    // supported source-card renderer now belongs to the scoped support workspace.
    const page = await supportContext.newPage(), url = `/api/v1/locations/${loc}/dashboard?business_date=${date()}`;
    await settled(page, url, () => page.goto(`/?location=${loc}`));
    const card = page.locator('article').filter({ has: page.getByRole('heading', { name: 'EBT tender', exact: true }) }); await expect(card).toContainText('Complete'); await expect(card).toContainText('USD 0.00'); await expect(card).toContainText('1 of 1 shift entered');
    const saved = await created.json() as { id: string }; expect((await context.request.delete(`${entries}/${saved.id}`, { headers: mutationHeaders(), data: { expected_version: 1 } })).status()).toBe(200);
    await settled(page, url, () => page.getByRole('button', { name: 'Refresh dashboard', exact: true }).click()); await expect(card).toContainText('0 of 1 shift entered'); await expect(card).not.toContainText('Complete');
    const latest = await (await context.request.get(`${root}/settings`, { headers })).json(); expect((await context.request.post(`${root}/settings`, { headers: mutationHeaders(), data: { expected_version: latest.version, enabled: false } })).status()).toBe(200);
    await settled(page, url, () => page.getByRole('button', { name: 'Refresh dashboard', exact: true }).click()); await expect(card).toContainText('Disabled'); await expect(card.getByText(/USD 0\.00/u)).toHaveCount(0);
  } finally { await supportContext.close(); await context.close(); await pool.end(); await inspect.end(); }
});
