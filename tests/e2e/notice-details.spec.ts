import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { addTenantMembership, applyLocationOperationsPreset, assignLocation, correctSafeDrop, createSafeDrop, provisionIdentity } from '@bm/database';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 25 Nov 2026: a notice says which station, who and what, not only "A large cash entry was recorded".
test('a large cash entry notice shows the station, who made it, the safe, the amount and the day', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Belair Notices');
  const station = target.locations[0];
  try {
    const user = await provisionIdentity(pool, { email: `nd-${randomUUID()}@example.test`, name: 'Maria Lopez', emailVerified: true });
    const membershipId = await addTenantMembership(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, subjectUserId: user, role: 'manager', idempotencyKey: randomUUID() });
    await assignLocation(pool, { tenantId: target.tenantId, actorUserId: target.owner.userId, membershipId, locationId: station, role: 'manager', activeFrom: '2020-01-01', idempotencyKey: randomUUID() });
    await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: station, membershipId, kind: 'manager',
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
    const managerSession = randomUUID();
    await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
      VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [managerSession, user, randomUUID().replaceAll('-', ''), target.tenantId]);
    await createSafeDrop(pool, { sessionId: managerSession, locationId: station, occurredAt: new Date().toISOString(), shiftAssignmentId: null,
      category: 'PNC Safe', amount: { currency: 'USD', minorUnits: '125000' }, pncMachineId: null, evidenceIds: [], notes: '', idempotencyKey: randomUUID() });
    const name = (await inspect.query<{ name: string }>('SELECT name FROM bm.locations WHERE tenant_id=$1 AND id=$2', [target.tenantId, station])).rows[0]?.name ?? '';

    const ownerContext = await actorContext(browser, target.owner), page = await ownerContext.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    try {
      await page.goto('/notifications');
      const line = page.locator('.notification-line').first();
      await expect(line).toHaveText(new RegExp(`^${name.replace(/[[\]]/gu, '\\$&')} · Safe drop · PNC Safe · \\$1,250\\.00 · [A-Z][a-z]{2} \\d{1,2}, \\d{4} · by Maria Lopez$`, 'u'));
      await expect(page.locator('.notification-line--more').first()).toHaveText(/^Time: \d{1,2}:\d{2} [AP]M$/u);
      await page.screenshot({ path: info.outputPath('notice-details.png'), fullPage: true });
      // Opening it goes to that safe drop on that day's cash page.
      await page.getByRole('button', { name: /A large cash entry was recorded/u }).first().click();
      await expect(page).toHaveURL(/\/operations\?location=.+&date=\d{4}-\d{2}-\d{2}&module=cash&open=safe_drop:/u);
      // Post-#227 audit F14: after the drop is changed again, the card shows "Since then" on its own line, on a phone too.
      const record = (await inspect.query<{ id: string }>("SELECT target_id AS id FROM bm.notification_inbox WHERE tenant_id=$1 AND target_type='safe_drop' LIMIT 1",
        [target.tenantId])).rows[0]?.id ?? '';
      await correctSafeDrop(pool, { sessionId: target.owner.sessionId, locationId: station, recordId: record, expectedVersion: 1,
        occurredAt: new Date().toISOString(), category: 'PNC Safe', pncMachineId: null, amount: { currency: 'USD', minorUnits: '5000' }, idempotencyKey: randomUUID() });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto('/notifications');
      // The card may show a Before line too; the Since then line is its own line (CI showed both orders).
      await expect(page.locator('.notification-line--history').filter({ hasText: 'Since then:' }).first()).toHaveText('Since then: Changed again, now version 2');
      await expect(page.locator('.notification-line').first()).not.toContainText('Changed again');
    } finally { await ownerContext.close(); }
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
