import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 19 Nov 2026: Reports → Months. A month closes 36 hours after its last day; only the owner reopens it,
// with a reason and a passkey; it closes again on Close or after 24 hours (canvas board "Owner · Months").
const monthOf = (offset: number) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
const label = (month: string, year = true) => new Date(`${month}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', ...(year ? { year: 'numeric' } : {}) });

test('The owner sees each month closed or open, reopens one with a reason and closes it again', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Months [close]');
  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  try {
    // No closing yet: the owner starts it, from this month on.
    await owner.goto('/reports?view=months');
    await expect(owner.getByRole('heading', { name: 'Months', level: 1 })).toBeVisible();
    await expect(owner.getByRole('link', { name: 'Months' })).toHaveAttribute('aria-current', 'page');
    await owner.getByRole('button', { name: 'Start closing months' }).click();
    await expect(owner.getByRole('button', { name: 'Start closing months' })).toHaveCount(0);
    await expect(owner.getByRole('row', { name: new RegExp(label(monthOf(0)), 'u') })).toContainText(/Open · closes/u);

    // As for existing businesses, closing started earlier: two months ago is closed.
    const c = await inspect.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
      await c.query('UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2', [monthOf(-3), target.tenantId]);
      await c.query('COMMIT');
    } finally { c.release(); }
    await owner.reload();
    const closedRow = owner.getByRole('row', { name: new RegExp(label(monthOf(-2)), 'u') });
    await expect(closedRow).toContainText('Closed');
    await owner.screenshot({ path: info.outputPath('months-closed.png'), fullPage: true });

    // Reopen it for every station, with a reason; managers may fix too.
    await closedRow.getByRole('button', { name: 'Reopen' }).click();
    const dialog = owner.getByRole('dialog', { name: `Reopen ${label(monthOf(-2))}` });
    await expect(dialog.getByText('Reopening is the only way to change a closed month.')).toBeVisible();
    await owner.screenshot({ path: info.outputPath('months-reopen-dialog.png'), fullPage: true });
    await dialog.getByRole('button', { name: 'Confirm with passkey and reopen' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Write why you are reopening it.');
    await dialog.getByLabel('Why are you reopening it? (required)').fill('Vendor invoice amount was typed wrong.');
    await dialog.getByLabel('Let managers fix it too').check();
    await dialog.getByRole('button', { name: 'Confirm with passkey and reopen' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(closedRow).toContainText(/Reopened · closes again in 2[34] h/u);
    await expect(owner.getByText(`Months [close] location A · ${label(monthOf(-2), false)} is open for fixes. Changes so far: 0.`)).toBeVisible();
    await owner.screenshot({ path: info.outputPath('months-reopened.png'), fullPage: true });

    // Close it again.
    await owner.getByRole('button', { name: `Close ${label(monthOf(-2), false)} again` }).first().click();
    await expect(owner.getByText(`Months [close] location A · ${label(monthOf(-2), false)} is open for fixes.`)).toHaveCount(0);
  } finally {
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
