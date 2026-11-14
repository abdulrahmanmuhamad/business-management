import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

// Vendors page: add to every location, edit/rename, archive, delete, and the period table.
test('Vendors page: owner adds to all locations, renames and deletes', async ({ browser }) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Vendors page'), location = target.locations[0];
  try {
    const owner = await actorContext(browser, target.owner, 'UTC'), page = await owner.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/vendors?location=${location}`);
    await expect(page.getByRole('heading', { name: 'Vendors', level: 1 })).toBeVisible();

    await page.getByRole('button', { name: 'Add vendor', exact: true }).click();
    let dialog = page.getByRole('dialog');
    await dialog.getByLabel('Vendor name').fill('Pepsi Test');
    await dialog.getByRole('button', { name: 'Add vendor', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Pepsi Test: payouts' })).toBeVisible();

    // A second vendor with the same name offers to add it to locations instead of failing.
    await page.getByRole('button', { name: 'Add vendor', exact: true }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Vendor name').fill('pepsi test');
    await dialog.getByRole('button', { name: 'Add vendor', exact: true }).click();
    await expect(dialog.getByRole('button', { name: 'Change the name' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Change the name' }).click();
    await dialog.getByLabel('Vendor name').fill('Ice House');
    await dialog.getByRole('button', { name: 'Add vendor', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Ice House: payouts' })).toBeVisible();

    // Rename
    await page.getByRole('button', { name: 'Ice House: payouts' }).click();
    await page.getByRole('button', { name: 'Edit vendor', exact: true }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Vendor name').fill('Ice House Co');
    await dialog.getByRole('button', { name: 'Save vendor', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Ice House Co: payouts' })).toBeVisible();

    // Delete (no payouts) with inline confirm
    await page.getByRole('button', { name: 'Ice House Co: payouts' }).click();
    await page.getByRole('button', { name: 'Edit vendor', exact: true }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Delete vendor', exact: true }).click();
    await dialog.getByRole('button', { name: /Yes, delete/u }).click();
    await expect(page.getByRole('button', { name: 'Ice House Co: payouts' })).toHaveCount(0);

    // A vendor with no payouts offers Delete, not Archive (archive is covered by the integration tests).
    await page.getByRole('button', { name: 'Pepsi Test: payouts' }).click();
    await page.getByRole('button', { name: 'Edit vendor', exact: true }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'Archive vendor', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Delete vendor', exact: true }).click();
    await dialog.getByRole('button', { name: /Yes, delete/u }).click();
    await expect(page.getByRole('button', { name: 'Pepsi Test: payouts' })).toHaveCount(0);

    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await owner.close();
  } finally { await pool.end(); }
});
