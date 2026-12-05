import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

// FX-08 / UX-03: the Locations list shows readiness derived from saved setup, with the missing steps as links, and
// says Unavailable (never Ready) when the readiness read fails.
test('Locations shows Draft or Setup needed with the missing steps, never a blanket Configured', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Readiness');
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    let reads = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/v1/setup-readiness') reads += 1; });
    await page.goto(`/administration?location=all&view=locations`);
    const table = page.getByRole('table');
    await expect(table.getByText('Configured', { exact: true })).toHaveCount(0);
    const rowA = table.getByRole('row').filter({ hasText: 'Readiness location A' });
    await expect(rowA).toContainText('Draft');
    await expect(rowA.getByRole('link', { name: 'Set up its PNC safe' })).toHaveAttribute('href', new RegExp(`location=${target.locations[0]}.*#pnc-source-setup`, 'u'));
    const rowC = table.getByRole('row').filter({ hasText: 'Readiness location C' });
    await expect(rowC.getByRole('link', { name: 'Set up its PNC safe' })).toHaveCount(0);
    expect(reads).toBe(1);
    // A failed read is Unavailable, not Ready.
    await page.route('**/api/v1/setup-readiness?**', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'UNAVAILABLE', message: 'x' }) }));
    await page.reload();
    await expect(table.getByRole('row').filter({ hasText: 'Readiness location A' })).toContainText('Unavailable');
    await expect(table.getByText('Ready', { exact: true })).toHaveCount(0);
    await context.close();
  } finally { await pool.end(); }
});
