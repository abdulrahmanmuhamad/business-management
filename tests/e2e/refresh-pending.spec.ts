import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { applyLocationOperationsPreset, createSafeDrop, getEntryPhotoRule, setEntryPhotoRule } from '@bm/database';
import type { Route } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool, withInspectionTenant } from './bm013-http-helpers';

// Post-#227 audit F11: a save signal that arrives while a read is still running (and may hold data from before the
// save) is not lost; one more read follows, so the view shows the save without waiting for the 30 s timer.
test('a save during a running read is shown once that read settles, not 30 seconds later', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool();
  const target = await createHttpTenant(pool, 'Synthetic pending refresh');
  const location = target.locations[0] ?? '';
  const rule = await getEntryPhotoRule(pool, { sessionId: target.owner.sessionId, locationId: location });
  if (rule.required) await setEntryPhotoRule(pool, { sessionId: target.owner.sessionId, locationId: location, required: false, expectedVersion: rule.version });
  const employee = await createTenantActor(pool, target, 'employee', [location], 'pending-refresh-employee');
  const context = await actorContext(browser, employee);
  const page = await context.newPage();
  try {
    await page.goto('/');
    await expect(page.getByText('No entries yet.')).toBeVisible();
    // Hold the next read of recent entries, and answer it with the answer from before the save.
    let stale: Awaited<ReturnType<Route['fetch']>> | null = null;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    await page.route('**/api/v1/me/entries?**', async (route) => {
      reads += 1;
      if (reads === 1) { stale = await route.fetch(); await held; await route.fulfill({ response: stale }); return; }
      await route.continue();
    });
    const signal = () => page.evaluate(() => { const channel = new BroadcastChannel('bm.refresh'); channel.postMessage('changed'); channel.close(); });
    await signal();
    await expect.poll(() => reads).toBe(1);
    // The save commits while that read is still out; its signal arrives while the view is busy.
    await createSafeDrop(pool, { sessionId: employee.sessionId, locationId: location, occurredAt: new Date().toISOString(), shiftAssignmentId: null,
      category: 'Reg Safe', amount: { currency: 'USD', minorUnits: '2500' }, pncMachineId: null, evidenceIds: [], notes: '', idempotencyKey: randomUUID() });
    await signal();
    await page.waitForTimeout(500);
    release();
    // One more read follows at once and shows the new entry (well before the 30 s timer).
    await expect(page.getByRole('link', { name: /Safe Drop/u })).toBeVisible({ timeout: 10_000 });
    expect(reads).toBe(2);
  } finally {
    await context.close();
    await pool.end();
  }
});

// Post-#227 audit F10: when access is removed while Home is open, its next read is refused and every figure is
// cleared, instead of the last money, pay and tank numbers staying on screen.
test('Home clears its figures when the manager loses the location', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic home access lost');
  const location = target.locations[0] ?? '';
  const manager = await createTenantActor(pool, target, 'manager', [location], 'home-access-manager');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: manager.membershipId ?? '', kind: 'manager',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const context = await actorContext(browser, manager);
  const page = await context.newPage();
  try {
    await page.goto(`/?location=${location}`);
    await expect(page.getByText(/^Checked \d/u)).toBeVisible();
    await withInspectionTenant(inspect, target.tenantId, (client) => client.query(
      "UPDATE bm.employee_location_assignments SET status = 'inactive' WHERE tenant_id = $1 AND employee_membership_id = $2", [target.tenantId, manager.membershipId ?? ""]));
    // Shown again from back/forward: the overview asks again and is refused.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await expect(page.getByText(/^Checked \d/u)).toHaveCount(0);
  } finally {
    await context.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});

// Post-#240 audit CP10: an older address's read that settles after the view moved to a new address (here the All
// filter after switching to Unread) cannot start a read of the old address or supersede the new one's result.
test('switching filters while the old read is out ends with the new filter shown, even when the old read settles last', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool();
  const target = await createHttpTenant(pool, 'Synthetic filter switch');
  const context = await actorContext(browser, target.owner);
  const page = await context.newPage();
  try {
    let releaseAll = () => {}, releaseUnread = () => {};
    const allHeld = new Promise<void>((resolve) => { releaseAll = resolve; });
    const unreadHeld = new Promise<void>((resolve) => { releaseUnread = resolve; });
    let allReads = 0, unreadReads = 0;
    await page.route('**/api/v1/me/notifications?**', async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('filter') === 'unread') { unreadReads += 1; if (unreadReads === 1) await unreadHeld; }
      else if (!url.searchParams.has('filter')) { allReads += 1; if (allReads === 1) await allHeld; }
      await route.continue();
    });
    await page.goto('/notifications');
    await expect.poll(() => allReads).toBe(1);
    await page.getByRole('button', { name: 'Unread', exact: true }).click();
    await expect.poll(() => unreadReads).toBe(1);
    // Coming back to the tab while the Unread read is out: one more read is owed to Unread.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    // The old All read settles first, then Unread's.
    releaseAll();
    await page.waitForTimeout(300);
    releaseUnread();
    await expect(page.getByText('Nothing unread.')).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => unreadReads).toBeGreaterThanOrEqual(2);
    expect(allReads).toBe(1);
  } finally {
    await context.close();
  }
});
