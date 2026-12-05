import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

// FX-10 / UX-06: grouped menu; a location switch keeps the date and module and drops record/document IDs; Back returns.
test('location switch keeps safe context, drops location-owned IDs, and Back returns', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Route context');
  const [a = '', b = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/pos?location=${a}&date=2026-12-03&tab=tills&doc=${randomUUID()}`);
    const sidebar = page.getByRole('navigation', { name: 'Primary navigation' });
    for (const group of ['Today', 'Team', 'Money', 'Reports', 'Settings']) await expect(sidebar.locator('.navigation-label').filter({ hasText: new RegExp(`^${group}$`, 'u') })).toBeVisible();
    const switcher = page.getByRole('form', { name: 'Location selection' });
    await switcher.getByRole('combobox').selectOption(b);
    await switcher.getByRole('button').click();
    await page.waitForURL(new RegExp(`location=${b}`, 'u'));
    const url = new URL(page.url());
    expect([url.searchParams.get('date'), url.searchParams.get('tab'), url.searchParams.get('doc')]).toEqual(['2026-12-03', 'tills', null]);
    await page.goBack();
    await page.waitForURL(new RegExp(`location=${a}`, 'u'));
    // Old deep links still open under current authority.
    for (const path of ['/administration?view=modules', '/settings', '/cash', '/transfers']) {
      const response = await page.goto(`${path}${path.includes('?') ? '&' : '?'}location=${a}`);
      expect(response?.status()).toBe(200);
    }
    await context.close();
  } finally { await pool.end(); }
});
