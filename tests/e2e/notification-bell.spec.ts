import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 23 Nov 2026 (Codex NTF-01): the bell shows the unread count on phone and desktop, the inbox filters to
// Unread or Needs action, and Mark all read can be undone. Two open tabs agree.
test('the bell counts unread notices; Mark all read and Undo update it, in both tabs', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Synthetic bell'), location = target.locations[0] ?? '';
  for (let i = 1; i <= 3; i += 1) {
    await inspect.query(`INSERT INTO bm.notification_inbox (tenant_id,sequence,recipient_id,location_id,source_key,kind,target_type,target_id,actor)
      VALUES ($1,$2,$3,$4,$5,'void_summary','void_summary',$6,'{"kind":"service","service":"notifications-v1"}')`, [target.tenantId, i, target.owner.membershipId, location, `bell-${i}`, randomUUID()]);
  }
  const context = await actorContext(browser, target.owner);
  try {
    const inbox = await context.newPage(), other = await context.newPage();
    await other.goto(`/?location=${location}`);
    await expect(other.getByRole('link', { name: 'Notifications, 3 unread' })).toBeVisible();
    await inbox.goto('/notifications');
    await expect(inbox.getByText('3 unread', { exact: true })).toBeVisible();
    await inbox.getByRole('button', { name: 'Needs action' }).click();
    await expect(inbox.getByText('Nothing needs your action.')).toBeVisible();
    await inbox.getByRole('button', { name: 'Unread' }).click();
    await expect(inbox.getByRole('button', { name: /End-of-day Void summary — Unread/u })).toHaveCount(3);
    await inbox.getByRole('button', { name: 'Mark all read' }).click();
    await expect(inbox.getByText('Marked 3 read.')).toBeVisible();
    await expect(inbox.getByText('Nothing unread.')).toBeVisible();
    // The other tab's bell follows.
    await expect(other.getByRole('link', { name: 'Notifications', exact: true })).toBeVisible();
    await inbox.getByRole('button', { name: 'Undo' }).click();
    await expect(inbox.getByText('Marked unread again.')).toBeVisible();
    await expect(inbox.getByText('3 unread', { exact: true })).toBeVisible();
    await expect(other.getByRole('link', { name: 'Notifications, 3 unread' })).toBeVisible();
    // On a phone the bell and its count stay in the top bar.
    await other.setViewportSize({ width: 390, height: 844 });
    await expect(other.getByRole('link', { name: 'Notifications, 3 unread' })).toBeVisible();
  } finally { await context.close(); await inspect.end(); await pool.end(); }
});
