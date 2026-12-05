import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { applyLocationOperationsPreset } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// FX-05 / UX-08: the menu offers Cash and Money transfers exactly where the cash workflows allow them.
const navLinks = (page: Page) => page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link');

test('a cash-disabled manager gets no Cash or Money transfers link; a permitted manager keeps them; the API agrees', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, `Menu ${randomUUID().slice(0, 6)}`);
  const [a = ''] = target.locations;
  try {
    const manager = await createTenantActor(pool, target, 'manager', [a], 'Menu manager');
    await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: a, membershipId: manager.membershipId ?? '', kind: 'manager',
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    const context = await actorContext(browser, manager, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    // Permitted: the links are there and lead somewhere usable.
    await page.goto(`/?location=${a}`);
    await expect(navLinks(page).filter({ hasText: 'Cash reconciliation' })).toHaveCount(1);
    await expect(navLinks(page).filter({ hasText: 'Money transfers' })).toHaveCount(1);
    // The owner turns cash off for this manager: no dead-end links, and the API still refuses directly.
    await inspect.query('INSERT INTO bm.cash_recon_manager_off (tenant_id, location_id, membership_id, set_by, set_at) VALUES ($1,$2,$3,$4,clock_timestamp())',
      [target.tenantId, a, manager.membershipId, target.owner.userId]);
    await page.goto(`/?location=${a}`);
    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
    await expect(navLinks(page).filter({ hasText: 'Cash reconciliation' })).toHaveCount(0);
    await expect(navLinks(page).filter({ hasText: 'Money transfers' })).toHaveCount(0);
    // Operations itself is still offered (generic Operations view no longer implies cash).
    await expect(navLinks(page).filter({ hasText: /^Operations$/u })).not.toHaveCount(0);
    const direct = await page.evaluate(async (location) => (await fetch(`/api/v1/cash?location=${location}`)).status, a);
    expect(direct).toBe(404);
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
