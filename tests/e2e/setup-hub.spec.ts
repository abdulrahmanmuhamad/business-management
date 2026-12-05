import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

// FX-09 / UX-03, UX-06: one setup journey per location, gas station and restaurant, progress from saved setup only.
test('the setup checklist walks a gas station and a restaurant through saved-setup steps', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Setup hub');
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/setup?location=all');
    await expect(page.getByRole('heading', { name: 'Location setup', level: 1 })).toBeVisible();
    await page.getByRole('list', { name: 'Locations you can open' }).getByRole('link', { name: 'Setup hub location A' }).click();
    await expect(page.getByRole('heading', { name: 'Setup hub location A', level: 1 })).toBeVisible();
    const steps = page.locator('.setup-steps > li');
    await expect(steps.filter({ hasText: 'PNC safe and report source' })).toContainText('To do');
    await expect(steps.filter({ hasText: 'People and access' }).getByRole('link', { name: /Open/u })).toHaveAttribute('href', new RegExp(`view=people`, 'u'));
    await expect(page.getByText(/Each PNC report covers 10:00 PM/u)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    // A restaurant has no gas-only step.
    await page.goto(`/setup?location=${target.locations[2]}`);
    await expect(page.getByRole('heading', { name: 'Setup hub location C', level: 1 })).toBeVisible();
    await expect(page.locator('.setup-steps > li').filter({ hasText: 'PNC safe' })).toHaveCount(0);
    await expect(page.getByText(/Each PNC report covers/u)).toHaveCount(0);
    // Entry from the Locations list.
    await page.goto('/administration?location=all&view=locations');
    await expect(page.getByRole('link', { name: /^Setup checklist/u }).first()).toHaveAttribute('href', /\/setup\?location=/u);
    await context.close();
  } finally { await pool.end(); }
});
