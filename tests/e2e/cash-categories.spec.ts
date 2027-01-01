import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, inspectionPool, runtimePool } from './bm013-http-helpers';
import { openPersonAccess } from './owner-access-helpers';
import { card, choose, entries, openPayout, openSafeDrop } from './transactions-helpers';

// Owner, 31 Dec 2026 (migration 293): categories for payouts and safe drops, and the Categories page.
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

for (const width of [1280, 390]) {
  test(`Payout and safe drop categories at ${width}px`, async ({ browser }, info) => {
    test.setTimeout(240_000);
    const pool = runtimePool(), inspect = inspectionPool(), phone = width < 500;
    const target = await createHttpTenant(pool, 'Categories [full managers]'), [location, second] = target.locations;
    const manager = await createTenantActor(pool, target, 'manager', [location], 'Dana');
    await grantOperations(pool, target, manager, location);
    const shot = async (page: Page, name: string, full = true) => { await page.waitForTimeout(200); await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), fullPage: full }); expect(await fits(page), name).toBe(true); };
    try {
      const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.setViewportSize({ width, height: 860 });

      // Settings leads to the panel; a category is added at two stores at once.
      await page.goto(`/settings?location=${location}`);
      await page.getByRole('link', { name: 'Open Safe drop and payout categories' }).click();
      const names = page.getByRole('dialog', { name: 'Names and alerts', exact: true });
      await expect(names.getByRole('region', { name: 'Payout categories' })).toContainText('Employee payment');
      await shot(page, 'names', false);
      const add = async (kind: 'payout' | 'safe drop', name: string, both = false) => {
        await names.getByRole('button', { name: `+ Add a ${kind} category` }).click();
        const box = page.getByRole('dialog', { name: `Add a ${kind} category`, exact: true });
        await box.getByLabel('Name').fill(name);
        if (both) { await box.getByRole('checkbox').nth(1).check(); await shot(page, 'add', false); }
        await box.getByRole('button', { name: both ? 'Add to 2 stores' : 'Add category', exact: true }).click();
        await expect(names.getByText(`${name} was added${both ? ' to 2 stores' : ''}.`)).toBeVisible();
      };
      await add('payout', 'ATM', true); await add('safe drop', 'Change fund');
      await shot(page, 'names-added', false);
      await names.getByRole('button', { name: 'Close', exact: true }).click();

      // They are choices in the forms, and lines in the same cards.
      const payout = await openPayout(page);
      await choose(payout, 'ATM');
      await expect(payout.getByLabel('Invoice number')).toHaveCount(0);
      await payout.getByLabel('Amount').fill('2000'); await shot(page, 'payout', false);
      await payout.getByRole('button', { name: 'Save payout' }).click();
      await expect(page.getByText('Payout saved.', { exact: true })).toBeVisible();
      const drop = await openSafeDrop(page);
      await choose(drop, 'Change fund'); await drop.getByLabel('Amount').fill('300'); await shot(page, 'drop', false);
      await drop.getByRole('button', { name: 'Save safe drop' }).click(); await expect(page.getByText('Safe Drop saved.', { exact: true })).toBeVisible();
      await expect(card(page, 'Payouts').locator('div', { hasText: /^ATM\$2,000\.00$/u })).toBeVisible();
      await expect(card(page, 'Payouts').locator('div', { hasText: /^Cash\$0\.00$/u })).toBeVisible();
      await expect(card(page, 'Safe drops').locator('div', { hasText: /^Change fund\$300\.00$/u })).toBeVisible();
      await expect(entries(page).filter({ hasText: 'ATM' })).toHaveCount(1);
      await shot(page, 'operations');
      // On a computer the page looks as before: its search finds a category by name.
      if (phone) { await page.getByRole('button', { name: 'Filter', exact: true }).click(); await page.getByLabel('Category', { exact: true }).selectOption({ label: 'ATM' }); await shot(page, 'filter', false); await page.getByRole('button', { name: 'Show 1 entry' }).click(); }
      else { await expect(page.getByLabel('Category', { exact: true })).toHaveCount(0); await page.getByLabel('Search entries').fill('atm'); }
      await expect(entries(page)).toHaveCount(1);

      // A category's line opens its entries of that day.
      await card(page, 'Payouts').getByRole('link', { name: 'ATM' }).click();
      await expect(page.getByRole('heading', { level: 1, name: 'Categories' })).toBeVisible();
      await expect(card(page, 'ATM')).toContainText('$2,000.00'); await expect(card(page, 'ATM')).toContainText('1 entry');
      await shot(page, 'one');
      await page.getByLabel('Category', { exact: true }).selectOption('');
      await expect(card(page, 'Payouts')).toContainText('$2,000.00'); await expect(card(page, 'Safe drops')).toContainText('$300.00');
      await page.getByRole('button', { name: 'This month' }).click(); await expect(page.getByRole('button', { name: 'This month' })).toHaveAttribute('aria-pressed', 'true');
      await expect(card(page, 'Payouts')).toContainText('$2,000.00'); await shot(page, 'all');
      await page.getByRole('button', { name: 'Pick dates' }).click(); await page.getByLabel('From').fill('2026-01-01'); await page.getByLabel('To', { exact: true }).fill('2026-01-31');
      await expect(card(page, 'Payouts')).toContainText('$0.00'); await expect(page.getByText(/^Jan 1 – Jan 31, 2026/u)).toBeVisible();
      await page.reload(); await expect(page.getByText(/^Jan 1 – Jan 31, 2026/u)).toBeVisible();
      await page.getByRole('button', { name: 'Today' }).click(); await card(page, 'Payouts').getByRole('button', { name: /^ATM/u }).click();
      await page.getByRole('list', { name: 'Entries' }).getByRole('link').click();
      await expect(page.getByRole('dialog')).toContainText('$2,000.00'); await expect(page.getByRole('dialog')).toContainText('ATM');
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

      // Rename, see who did it, remove and bring back. The page's "Add category" goes to the same place.
      await page.goto(`/categories?location=${location}`); await page.getByRole('link', { name: 'Add category' }).click();
      await names.getByRole('button', { name: 'Edit ATM', exact: true }).click();
      let edit = page.getByRole('dialog', { name: 'Edit ATM', exact: true }); await edit.getByLabel('Name').fill('Cash machine'); await edit.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(names.getByText('ATM is now Cash machine.')).toBeVisible(); await expect(card(page, 'Payouts')).toContainText('Cash machine');
      await names.getByRole('button', { name: 'Edit Cash machine', exact: true }).click(); edit = page.getByRole('dialog', { name: 'Edit Cash machine', exact: true });
      await expect(edit).toContainText('ATM → Cash machine'); await shot(page, 'edit', false);
      await edit.getByRole('button', { name: 'Remove this category' }).click();
      const remove = page.getByRole('dialog', { name: 'Remove Cash machine?' }); await shot(page, 'remove', false); await remove.getByRole('button', { name: 'Remove Cash machine' }).click();
      await expect(names.getByRole('region', { name: 'Removed categories' })).toContainText('Cash machine'); await names.getByRole('button', { name: 'Bring back Cash machine' }).scrollIntoViewIfNeeded(); await shot(page, 'removed', false);
      await names.getByRole('button', { name: 'Close', exact: true }).click();
      const again = await openPayout(page); await expect(again.getByRole('radio', { name: 'Cash machine' })).toHaveCount(0); await again.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(card(page, 'Payouts')).toContainText('Cash machine');
      await page.getByRole('button', { name: 'Names and alerts', exact: true }).click(); await names.getByRole('button', { name: 'Bring back Cash machine' }).click(); await expect(names.getByText('Cash machine is back.')).toBeVisible();
      // The other store kept its own name.
      await page.goto(`/operations?location=${second}&module=cash`); await expect(card(page, 'Payouts')).toContainText('ATM');

      // A manager changes categories only when the owner allows it.
      const theirs = await actorContext(browser, manager, 'UTC'), mine = await theirs.newPage(); await mine.setViewportSize({ width, height: 860 });
      await mine.goto(`/operations?location=${location}&module=cash#names-and-alerts`);
      await expect(mine.getByText('Only the owner, partners and managers they allow can change categories.')).toBeVisible(); await expect(mine.getByRole('button', { name: /^(Edit|Rename) /u })).toHaveCount(0);
      await page.goto(`/administration?location=${location}&view=people`); await openPersonAccess(page, 'Dana manager');
      const right = page.getByRole('region', { name: 'Change categories', exact: true }); await expect(right.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
      await right.getByRole('switch').click(); await expect(right.getByRole('status')).toHaveText('Saved.'); await shot(page, 'people');
      await mine.reload(); await mine.goto(`/categories?location=${location}`); await expect(mine.getByRole('link', { name: 'Add category' })).toBeVisible();
      await mine.goto(`/operations?location=${location}&module=cash#names-and-alerts`); await expect(mine.getByRole('button', { name: 'Edit Cash machine' })).toBeVisible();
      await theirs.close(); await context.close();
    } finally { await pool.end(); await inspect.end(); }
  });
}
