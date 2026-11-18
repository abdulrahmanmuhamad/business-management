import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import * as db from '@bm/database';
import { managerStartsNarrow, actorContext, createHttpTenant, createSupportActor, createTenantActor, inspectionPool, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers.js';

const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
const endpoint = (location: string) => `/api/v1/locations/${location}/access-setup?collection=assignments&limit=100`;

async function restrictedPartner(pool: db.DatabasePool, inspect: db.DatabasePool, fixture: HttpTenant) {
  const partner = await createTenantActor(pool, fixture, 'partner', [], 'Synthetic R1 limited partner');
  if (!partner.membershipId) throw Error('Partner membership missing');
  const grants = await inspect.query('SELECT id,version FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND revoked_at IS NULL', [fixture.tenantId, partner.membershipId]);
  for (const grant of grants.rows) await db.revokePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.owner.userId, grantId: grant.id, expectedVersion: grant.version, idempotencyKey: randomUUID() });
  await db.delegatePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.owner.userId, subjectMembershipId: partner.membershipId,
    grant: { locationId: null, feature: 'about', actions: ['view'], fields: ['*'], canDelegate: false }, idempotencyKey: randomUUID() });
  return partner;
}
async function assignments(pool: db.DatabasePool, fixture: HttpTenant, partner: HttpActor) {
  if (!partner.membershipId) throw Error('Partner membership missing');
  return db.delegatePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.owner.userId, subjectMembershipId: partner.membershipId,
    grant: { locationId: null, feature: 'location_assignments', actions: ['view', 'manage_assignments'], fields: ['*'], canDelegate: false }, idempotencyKey: randomUUID() });
}
async function navigation(page: Page, width: number) {
  if (width === 390) {
    const dialog = page.getByRole('dialog', { name: 'Navigation menu' });
    if (!await dialog.isVisible()) await page.getByRole('button', { name: 'Open navigation menu' }).click();
    return dialog.getByRole('navigation', { name: 'Mobile primary navigation', exact: true });
  }
  return page.getByRole('navigation', { name: 'Primary navigation', exact: true });
}
function signal() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

for (const width of [1280, 390]) {
  test(`FE-01 R1 exact authorized partner server capability and clicked Administration at ${width}px`, async ({ browser }, info) => {
    const pool = runtimePool(), inspect = inspectionPool();
    try {
      const fixture = await createHttpTenant(pool, 'Synthetic R1 positive'), partner = await restrictedPartner(pool, inspect, fixture);
      await assignments(pool, fixture, partner);
      const context = await actorContext(browser, partner);
      try {
        const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
        const businessWideReads: string[] = []; page.on('request', request => { if (request.url().includes('/administration/discovery')) businessWideReads.push(request.url()); });
        await page.goto(`/?location=${fixture.locations[0]}`);
        const response = await context.request.get(endpoint(fixture.locations[0]), { headers });
        expect(response.status()).toBe(200); const capability = await response.json(); expect(capability.can_manage_assignments).toBe(true);
        const actual = (await inspect.query('SELECT location_id,feature,actions,fields,can_delegate FROM bm.permission_grants WHERE tenant_id=$1 AND membership_id=$2 AND revoked_at IS NULL ORDER BY feature', [fixture.tenantId, partner.membershipId])).rows;
        expect(actual).toEqual([
          { location_id: null, feature: 'about', actions: ['view'], fields: ['*'], can_delegate: false },
          { location_id: null, feature: 'location_assignments', actions: ['view', 'manage_assignments'], fields: ['*'], can_delegate: false }
        ]);
        const link = (await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true });
        await expect(link).toBeVisible(); await expect(link).toHaveAttribute('href', `/administration?location=${fixture.locations[0]}`);
        await page.screenshot({ path: info.outputPath('authorized-navigation.png'), fullPage: true });
        await link.click(); await expect(page).toHaveURL(new RegExp(`/administration\\?location=${fixture.locations[0]}$`, 'u'));
        await expect(page.getByRole('heading', { name: 'Access And Support Administration', exact: true })).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Location Assignment', exact: true })).toBeVisible();
        expect(businessWideReads).toEqual([]);
        await page.screenshot({ path: info.outputPath('clicked-destination.png'), fullPage: true });
        writeFileSync(info.outputPath('server-to-shell.json'), JSON.stringify({ capability, grants: actual, width }, null, 2));
      } finally { await context.close(); }
    } finally { await pool.end(); await inspect.end(); }
  });

  test(`FE-01 R1 unauthorized partner has neither navigation nor assignment access at ${width}px`, async ({ browser }) => {
    const pool = runtimePool(), inspect = inspectionPool();
    try {
      const fixture = await createHttpTenant(pool, 'Synthetic R1 negative'), partner = await restrictedPartner(pool, inspect, fixture);
      const context = await actorContext(browser, partner);
      try {
        const page = await context.newPage(); await page.setViewportSize({ width, height: 900 }); await page.goto(`/?location=${fixture.locations[0]}`);
        const response = await context.request.get(endpoint(fixture.locations[0]), { headers });
        expect(response.status()).toBe(404); expect(await response.json()).toEqual({ error: 'not_found' });
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
      } finally { await context.close(); }
    } finally { await pool.end(); await inspect.end(); }
  });

  test(`FE-01 R1 manager delegation ceiling, location switch and revocation at ${width}px`, async ({ browser }, info) => {
    const pool = runtimePool(), inspect = inspectionPool();
    try {
      const fixture = await createHttpTenant(pool, 'Synthetic R1 manager'), manager = await createTenantActor(pool, fixture, 'manager', fixture.locations.slice(0, 2), 'Synthetic R1 manager');
      await managerStartsNarrow(fixture, manager);
      if (!manager.membershipId) throw Error('Manager membership missing');
      const context = await actorContext(browser, manager);
      try {
        const page = await context.newPage(); await page.setViewportSize({ width, height: 900 }); await page.goto(`/?location=${fixture.locations[0]}`);
        expect((await context.request.get(endpoint(fixture.locations[0]), { headers })).status()).toBe(404);
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
        const operation = await db.delegatePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.owner.userId, subjectMembershipId: manager.membershipId,
          grant: { locationId: fixture.locations[0], feature: 'operations', actions: ['view', 'create', 'edit'], fields: ['operations.*'], canDelegate: true }, idempotencyKey: randomUUID() });
        await db.delegatePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.owner.userId, subjectMembershipId: manager.membershipId,
          grant: { locationId: fixture.locations[0], feature: 'schedules', actions: ['view', 'create', 'edit', 'cancel', 'approve'], fields: ['schedule', 'operations.*'], canDelegate: true }, idempotencyKey: randomUUID() });
        await page.reload(); const response = await context.request.get(endpoint(fixture.locations[0]), { headers }); expect(response.status()).toBe(200); expect((await response.json()).can_manage_assignments).toBe(true);
        await (await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Location Assignment', exact: true })).toBeVisible();
        await page.getByLabel('Location', { exact: true }).selectOption(fixture.locations[1]); await page.getByRole('button', { name: 'Apply', exact: true }).click();
        await expect(page.getByLabel('Location', { exact: true })).toHaveValue(fixture.locations[1]);
        expect((await context.request.get(endpoint(fixture.locations[1]), { headers })).status()).toBe(404);
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
        await db.revokePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.owner.userId, grantId: operation, expectedVersion: 1, idempotencyKey: randomUUID() });
        await page.goto(`/?location=${fixture.locations[0]}`); expect((await context.request.get(endpoint(fixture.locations[0]), { headers })).status()).toBe(404);
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
        await page.screenshot({ path: info.outputPath('manager-revoked.png'), fullPage: true });
      } finally { await context.close(); }
    } finally { await pool.end(); await inspect.end(); }
  });

  test(`FE-01 R1 loading and transient reads preserve current navigation; old success cannot restore revoked scope at ${width}px`, async ({ browser }, info) => {
    const pool = runtimePool(), inspect = inspectionPool(), held = signal(), started = signal(), finished = signal();
    try {
      const fixture = await createHttpTenant(pool, 'Synthetic R1 recovery'), partner = await restrictedPartner(pool, inspect, fixture), assignment = await assignments(pool, fixture, partner);
      const context = await actorContext(browser, partner);
      try {
        const page = await context.newPage(); await page.setViewportSize({ width, height: 900 });
        const pattern = `**/api/v1/locations/${fixture.locations[0]}/access-setup?collection=assignments*`;
        await page.route(pattern, route => route.fulfill({ status: 503, json: { error: 'unavailable' } }), { times: 1 });
        const unavailable = page.waitForResponse(response => response.url().includes(`/locations/${fixture.locations[0]}/access-setup?collection=assignments`));
        await page.goto(`/administration?location=${fixture.locations[0]}`); expect((await unavailable).status()).toBe(503);
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toBeVisible();
        const recovered = await context.request.get(endpoint(fixture.locations[0]), { headers }); expect(recovered.status()).toBe(200); expect((await recovered.json()).can_manage_assignments).toBe(true);
        await page.route(pattern, async route => {
          const response = await route.fetch({ headers: { ...route.request().headers(), ...headers } });
          expect(response.status()).toBe(200); expect((await response.json()).can_manage_assignments).toBe(true);
          started.resolve(); await held.promise; await route.fulfill({ response }).catch(() => {}); finished.resolve();
        }, { times: 1 });
        await page.reload(); await started.promise;
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toHaveAttribute('href', `/administration?location=${fixture.locations[0]}`);
        await db.revokePermission(pool, { tenantId: fixture.tenantId, actorUserId: fixture.owner.userId, grantId: assignment, expectedVersion: 1, idempotencyKey: randomUUID() });
        expect((await context.request.get(endpoint(fixture.locations[0]), { headers })).status()).toBe(404);
        await page.goto(`/?location=${fixture.locations[1]}`);
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
        held.resolve(); await finished.promise;
        await expect((await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0);
        await expect(page.getByLabel('Location', { exact: true })).toHaveValue(fixture.locations[1]);
        expect((await context.request.get(endpoint(fixture.locations[1]), { headers })).status()).toBe(404);
        await page.screenshot({ path: info.outputPath('revoked-after-old-success.png'), fullPage: true });
      } finally { held.resolve(); await context.close(); }
    } finally { held.resolve(); await pool.end(); await inspect.end(); }
  });
}

for (const kind of ['owner', 'employee', 'platform', 'READ_ONLY', 'FULL'] as const) {
  test(`FE-01 R1 authoritative ${kind} control keeps Administration boundaries`, async ({ browser }) => {
    const pool = runtimePool(), inspect = inspectionPool();
    try {
      const fixture = await createHttpTenant(pool, `Synthetic R1 ${kind}`);
      const actor = kind === 'owner' ? fixture.owner : kind === 'employee' ? await createTenantActor(pool, fixture, 'employee', [fixture.locations[0]], 'Synthetic R1 employee')
        : await createSupportActor(pool, inspect, fixture, { label: `Synthetic R1 ${kind}`, ...(kind === 'platform' ? {} : { mode: kind, recordTypes: ['locations'] as const, fields: ['name', 'location_type', 'timezone', 'currency', 'locations.settings'] }) });
      const context = await actorContext(browser, actor);
      try {
        const response = await context.request.get(endpoint(fixture.locations[0]), { headers }); expect(response.status()).toBe(kind === 'owner' ? 200 : 404);
        if (kind === 'owner') expect((await response.json()).can_manage_assignments).toBe(true);
        const page = await context.newPage();
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 900 }); await page.goto(`/?location=${fixture.locations[0]}`);
          if (kind === 'platform') { await expect(page).toHaveURL(/\/pending$/u); await expect(page.getByRole('link', { name: 'Operational setup', exact: true })).toHaveCount(0); }
          else {
            const link = (await navigation(page, width)).getByRole('link', { name: 'Operational setup', exact: true });
            if (kind === 'owner') { await expect(link).toBeVisible(); await link.click(); await (await navigation(page, width)).getByRole('link', { name: 'People & access', exact: true }).click(); await expect(page.getByRole('heading', { name: 'People & access', exact: true })).toBeVisible(); await page.getByRole('button', { name: 'Manage access', exact: true }).first().click(); await expect(page.getByRole('heading', { name: 'Location assignments', exact: true })).toBeVisible(); }
            else await expect(link).toHaveCount(0);
          }
        }
      } finally { await context.close(); }
    } finally { await pool.end(); await inspect.end(); }
  });
}
