import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

// Owner, 23 Nov 2026 (Codex NTF-04): the owner sees what happened to emails to the accountant and to notice
// push/email, and which channels are set up (the test worker reports them all as set up).
test('the owner sees email delivery on the Accountants page', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Synthetic delivery'), context = await actorContext(browser, target.owner);
  try {
    const page = await context.newPage();
    await page.goto('/accountants');
    const card = page.getByRole('region', { name: 'Email delivery' });
    await expect(card.getByText('Emails to your accountant')).toBeVisible();
    await expect(card.getByText(/^Set up · last 30 days: 0 sent, 0 held back/u)).toBeVisible();
    await expect(card.getByText(/^Push set up, email set up · last 30 days: 0 sent/u)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  } finally { await context.close(); await pool.end(); }
});
