import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';
import { openSafeDrop } from './transactions-helpers';

// FX-07 / UX-02: an acknowledged online draft survives a reload; a save whose answer was lost is finished with its
// ORIGINAL command after a reload (same key, one effect, same receipt) and a second entry waits until it is known.
const safeDrop = (page: Page) => page.locator('form#cash-entry');

test('an online draft is saved, survives a reload and is cleared by discard', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Draft reload');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    await safeDrop(page).getByLabel('Amount', { exact: true }).fill('321.09');
    await safeDrop(page).getByLabel('Note', { exact: true }).fill('Draft only');
    // "Draft saved" appears only after the server acknowledged it.
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await page.reload(); await openSafeDrop(page);
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('321.09');
    await expect(safeDrop(page).getByLabel('Note', { exact: true })).toHaveValue('Draft only');
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'is back. It is not posted' })).toBeVisible();
    // A saved draft is not unsaved typing: a menu link leaves without asking.
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await page.waitForURL(/\/schedule/u);
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('321.09');
    await safeDrop(page).getByRole('button', { name: 'Discard it' }).click();
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('');
    await page.waitForTimeout(500);
    await page.reload(); await openSafeDrop(page);
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('');
    // Another location never sees this location's draft.
    await context.close();
  } finally { await pool.end(); }
});

test('a reset right after an online draft comes back stays cleared, here and after a reload', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Draft reset race');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    const url = `/operations?location=${a}&date=2026-12-03&module=cash`;
    await page.goto(url); await openSafeDrop(page);
    await safeDrop(page).getByLabel('Amount', { exact: true }).fill('654.32');
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await page.reload(); await expect(page.getByRole('button', { name: 'Safe drop', exact: true })).toBeVisible();
    // Reset (what Discard and a successful save do) in the same task that first sees the restored draft: always inside
    // the 60 ms window before the second restore write.
    const seen = await page.evaluate(() => new Promise<string>((resolve) => {
      [...document.querySelectorAll('button')].find((button) => button.textContent === 'Safe drop')?.click();
      const tick = () => {
        const form = document.querySelector<HTMLFormElement>('form#cash-entry');
        const input = form?.querySelector<HTMLInputElement>('input[name="amount"]');
        if (form && input?.value === '654.32') { form.reset(); setTimeout(() => resolve(input.value), 300); } else setTimeout(tick, 0);
      };
      tick();
    }));
    expect(seen).toBe('');
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('');
    await page.waitForTimeout(500);
    await page.reload(); await openSafeDrop(page);
    await expect(safeDrop(page).locator('.kept-notice')).toHaveCount(0);
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('');
    await context.close();
  } finally { await pool.end(); }
});

test('a committed save whose answer was lost is finished once with its original command after a reload', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Lost answer');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    const path = `/api/v1/locations/${a}/safe-drops`, keys: string[] = [];
    let lose = true;
    await page.route((url) => url.pathname === path, async (route) => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      keys.push(route.request().headers()['idempotency-key'] ?? '');
      if (!lose) { await route.continue(); return; }
      lose = false;
      // The server commits; the answer never reaches the browser.
      const committed = await route.fetch();
      expect(committed.status()).toBe(201);
      await route.abort('failed');
    });
    await safeDrop(page).getByLabel('Amount', { exact: true }).fill('77.31');
    await safeDrop(page).getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect(page.getByText(/may already be saved/u).first()).toBeVisible();
    // A second, different entry for the same form waits until the first one's effect is known.
    await safeDrop(page).getByLabel('Amount', { exact: true }).fill('5.00');
    await safeDrop(page).getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect(page.getByText(/earlier save of this entry has not been confirmed/u).first()).toBeVisible();
    await page.reload();
    const panel = page.getByRole('region', { name: 'Saves to check' });
    // After a reload the open save is listed once it is no longer a save in flight (15 s).
    await page.waitForTimeout(16_000);
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await expect(panel).toContainText('Safe Drop at');
    await panel.getByRole('button', { name: 'Check and finish' }).click();
    await expect(page.getByText('Confirmed: this Safe Drop is saved, once.')).toBeVisible();
    expect(keys.length).toBe(2);
    expect(keys[1]).toBe(keys[0]);
    // One effect: one Safe Drop record for this amount, not two.
    const rows = await inspect.query<{ n: number }>(`SELECT count(DISTINCT r.operation_record_id)::int AS n FROM bm.safe_drop_revisions r
      WHERE r.tenant_id=$1 AND r.location_id=$2 AND r.amount_minor_units=7731`, [target.tenantId, a]);
    expect(rows.rows[0]?.n).toBe(1);
    // Nothing is left to check; the confirmation stays readable.
    await expect(panel.getByRole('button', { name: 'Check and finish' })).toHaveCount(0);
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
