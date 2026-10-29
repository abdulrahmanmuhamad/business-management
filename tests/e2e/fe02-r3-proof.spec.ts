import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createSafeDrop, executeFoundationCounterCommand } from '@bm/database';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, mutationHeaders, runtimePool } from './bm013-http-helpers';

function signal() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const headers = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };

for (const width of [1280, 390]) {
  test(`FE02 R3 enabled Lottery distinguishes all three zero differences from missing ${width}`, async ({ browser }, info) => {
    const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE02 R3 zero Lottery');
    const location = target.locations[0], actor = await createTenantActor(pool, target, 'employee', [location], 'R3 Lottery author');
    const owner = await actorContext(browser, target.owner), worker = await actorContext(browser, actor);
    try {
      const root = `/api/v1/locations/${location}/lottery`;
      expect((await owner.request.post(`${root}/settings`, { headers: mutationHeaders(), data: { enabled: true, expected_version: 0 } })).status()).toBe(200);
      const page = await worker.newPage(); await page.setViewportSize({ width, height: 900 });
      await page.goto(`/operations?module=lottery&location=${location}`);
      const lottery = page.getByRole('region', { name: 'Lottery', exact: true });
      await expect(lottery.getByText('Incomplete — Actual or Registered is missing', { exact: true })).toHaveCount(3);
      for (const component of ['Lottery Sales', 'Lottery Payouts', 'Scratch-Off Sales']) {
        const row = lottery.getByRole('region', { name: component, exact: true });
        for (const field of ['Actual', 'Registered']) {
          await row.getByLabel(`${component} ${field} amount`, { exact: true }).fill('0.00');
          const saved = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === `${root}/contributions`);
          await row.getByRole('button', { name: `Save ${component} ${field}`, exact: true }).click();
          expect((await saved).status()).toBe(201);
          await expect(row.getByRole('button', { name: `View ${component} ${field} history`, exact: true })).toBeVisible();
          if (field === 'Actual') await expect(row.getByText('Incomplete — Actual or Registered is missing', { exact: true })).toBeVisible();
        }
        await expect(row.getByText('Difference: USD 0.00', { exact: true })).toBeVisible();
      }
      await page.reload(); await expect(lottery.getByText('Difference: USD 0.00', { exact: true })).toHaveCount(3);
      await lottery.getByRole('button', { name: 'View Lottery Sales Actual history', exact: true }).click();
      await expect(lottery.getByText(new RegExp(`Actor ${actor.userId}`, 'u'))).toBeVisible();
      const response = await worker.request.get('/api/v1/me/lottery/contributions', { headers }); expect(response.status()).toBe(200);
      const entries = await response.json() as { items: { amount: { minor_units: string }; version: number }[] };
      expect(entries.items).toHaveLength(6); expect(entries.items.every(item => item.amount.minor_units === '0' && item.version === 1)).toBe(true);
      await info.attach('persisted-zero-cells', { body: JSON.stringify(entries), contentType: 'application/json' });
      await page.screenshot({ path: info.outputPath('lottery-zero-history.png'), fullPage: true });
      // The generic consumer intentionally does not implement operation.changed.
      // Retain and assert its real terminal history, then leave the shared fixture
      // healthy through the existing supported command, as the Fuel proof does.
      const inspector = inspectionPool();
      try {
        const deliveries = async () => (await inspector.query(
          `SELECT d.status,d.attempt_count,d.last_error FROM bm.outbox_events e
             JOIN bm.outbox_deliveries d ON d.tenant_id=e.tenant_id AND d.event_id=e.id
            WHERE e.tenant_id=$1 AND e.aggregate_type='lottery' AND d.consumer='foundation-worker'
            ORDER BY e.id`, [target.tenantId])).rows;
        const terminal = Array.from({ length: 6 }, () => ({ status: 'quarantined', attempt_count: 1, last_error: 'Unsupported foundation event type or schema version.' }));
        await expect.poll(deliveries).toEqual(terminal);
        const before = await worker.request.get('http://127.0.0.1:3101/ready'); expect(before.status()).toBe(503);
        const recovery = await executeFoundationCounterCommand(pool, { tenantId: target.tenantId, actorId: target.owner.userId, locationId: location,
          counterId: randomUUID(), name: 'Synthetic R3 queue fixture recovery', delta: '1', expectedVersion: 0, idempotencyKey: randomUUID() });
        const effect = async () => (await inspector.query(
          `SELECT status,attempt_count,(SELECT count(*)::int FROM bm.consumer_effects WHERE tenant_id=$1 AND event_id=$2) effects
             FROM bm.outbox_deliveries WHERE tenant_id=$1 AND event_id=$2 AND consumer='foundation-worker'`, [target.tenantId, recovery.outboxEventId])).rows[0];
        await expect.poll(effect).toMatchObject({ status: 'processed', attempt_count: 1, effects: 1 });
        await expect.poll(async () => { const ready = await worker.request.get('http://127.0.0.1:3101/ready'); return { status: ready.status(), lastFailure: (await ready.json() as { lastFailure: unknown }).lastFailure }; }).toEqual({ status: 200, lastFailure: null });
        expect(await deliveries()).toEqual(terminal);
        await info.attach('lottery-consumer-boundary', { body: JSON.stringify({ deliveries: await deliveries(), recovery: await effect(), readinessBefore: await before.json() }), contentType: 'application/json' });
      } finally { await inspector.end(); }
    } finally { await Promise.all([owner.close(), worker.close()]); await pool.end(); }
  });

  for (const change of ['date', 'location', 'unmount', 'record', 'close'] as const) {
    test(`FE02 R3 old Operations success cannot cross ${change} ${width}`, async ({ browser }, info) => {
      const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic FE02 R3 Operations race');
      const location = target.locations[0], other = target.locations[1], context = await actorContext(browser, target.owner);
      const held = signal(), entered = signal(), finished = signal();
      try {
        const now = Math.floor(Date.now() / 1000) * 1000, date = new Date(now).toISOString().slice(0, 10), yesterday = new Date(now - 86400000).toISOString().slice(0, 10);
        const save = (place: string, at: number, minorUnits: string) => createSafeDrop(pool, { sessionId: target.owner.sessionId, locationId: place, occurredAt: new Date(at).toISOString(), category: 'Liquid Cash', pncMachineId: null, amount: { currency: 'USD', minorUnits }, idempotencyKey: randomUUID() });
        const old = await save(location, now, '111'); await save(location, now, '444'); await save(other, now, '222'); await save(location, now - 86400000, '333');
        const page = await context.newPage(); await page.setViewportSize({ width, height: 900 }); await page.goto(`/operations?location=${location}`);
        const panel = page.locator('section.record-panel').filter({ has: page.getByRole('heading', { name: 'Safe Drops', exact: true }) });
        const oldButton = panel.getByRole('button').filter({ hasText: 'USD 1.11' }); await expect(oldButton).toBeVisible();
        const detail = page.getByRole('region', { name: 'Transaction detail', exact: true });
        if (change === 'record' || change === 'close') { await oldButton.click(); await expect(detail).toBeVisible(); }
        const endpoint = `/api/v1/locations/${location}/safe-drops`;
        const match = (url: URL) => change === 'record' || change === 'close' ? url.pathname === `${endpoint}/${old.id}` : url.pathname === endpoint && url.searchParams.get('business_date') === date;
        await page.route(match, async route => { const response = await route.fetch(); expect(response.status()).toBe(200); entered.resolve(); await held.promise; await route.fulfill({ response }); finished.resolve(); });
        if (change === 'record' || change === 'close') await oldButton.click(); else await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await entered.promise;
        if (change === 'date') { await page.getByLabel('Business date', { exact: true }).fill(yesterday); await expect(panel.getByRole('button').filter({ hasText: 'USD 3.33' })).toBeVisible(); }
        if (change === 'location') { await page.goto(`/operations?location=${other}`); await expect(panel.getByRole('button').filter({ hasText: 'USD 2.22' })).toBeVisible(); }
        if (change === 'unmount') { await page.goto('/my-entries'); await expect(page.getByRole('heading', { name: 'My Entries', exact: true })).toBeVisible(); }
        if (change === 'record') { await panel.getByRole('button').filter({ hasText: 'USD 4.44' }).click(); await expect(detail.getByLabel('Amount', { exact: true })).toHaveValue('4.44'); }
        if (change === 'close') { await detail.getByRole('button', { name: 'Close', exact: true }).click(); await expect(detail).toBeHidden(); }
        held.resolve(); await finished.promise;
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        if (change === 'date' || change === 'location') await expect(panel.getByRole('button').filter({ hasText: 'USD 1.11' })).toHaveCount(0);
        if (change === 'record') await expect(detail.getByLabel('Amount', { exact: true })).toHaveValue('4.44');
        if (change === 'close' || change === 'unmount') await expect(detail).toBeHidden();
        if (change === 'unmount') await expect(page.getByRole('heading', { name: 'My Entries', exact: true })).toBeVisible();
        await info.attach('held-real-response', { body: JSON.stringify({ change, source: old.id, sourceDate: date, releasedAfterNewContext: true }), contentType: 'application/json' });
      } finally { held.resolve(); await context.close(); await pool.end(); }
    });
  }
}
