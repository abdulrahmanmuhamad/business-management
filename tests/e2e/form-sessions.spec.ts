import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

// FX-06 / UX-02: typed Safe Drop and Payout entries survive module, day, location and Back moves inside the app, are
// never shared between locations, and leaving the page asks first (Stay keeps focus and typing).
const safeDrop = (page: Page) => page.locator('form#cash-entry');
const payout = (page: Page) => page.locator('form#new-payout');
const tab = (page: Page, name: string) => page.getByRole('navigation', { name: 'Daily modules' }).getByRole('link', { name });

test('unsent entries are kept across module, day, location and Back, and leaving asks first', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Form sessions');
  const [a = '', b = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`);
    await safeDrop(page).getByLabel('Amount', { exact: true }).fill('123.45');
    await safeDrop(page).getByLabel('Notes').fill('Evening drop');
    await payout(page).getByLabel('Amount', { exact: true }).fill('42.00');
    // Another module and back: both forms come back as typed.
    await tab(page, 'POS reports').click();
    await expect(safeDrop(page)).toHaveCount(0);
    await tab(page, 'Safe Drops & Payouts').click();
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('123.45');
    await expect(safeDrop(page).getByLabel('Notes')).toHaveValue('Evening drop');
    await expect(payout(page).getByLabel('Amount', { exact: true })).toHaveValue('42.00');
    await expect(safeDrop(page).getByRole('status').filter({ hasText: 'kept while you were away' })).toBeVisible();
    // Browser Back (in-page history) does not trap the person and still restores.
    await tab(page, 'POS reports').click();
    await page.goBack();
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('123.45');
    // Another business day has its own, empty form; coming back restores this day's entry.
    await page.getByRole('button', { name: 'Next day →' }).click();
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('');
    await page.getByRole('button', { name: '← Previous day' }).click();
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('123.45');
    // Location Apply asks; Keep moves to B where nothing of A's entry appears.
    const switcher = page.getByRole('form', { name: 'Location selection' });
    await switcher.getByRole('combobox').selectOption(b);
    await switcher.getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: 'You have an unsent entry' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep it and leave' }).click();
    await page.waitForURL(new RegExp(`location=${b}`, 'u'));
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('');
    await switcher.getByRole('combobox').selectOption(a);
    await switcher.getByRole('button').click();
    await page.waitForURL(new RegExp(`location=${a}`, 'u'));
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('123.45');
    // A menu link loads a new page: only Stay or Discard. Stay keeps the page, the typing and returns focus.
    const notes = safeDrop(page).getByLabel('Notes');
    await notes.focus();
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Keep it and leave' })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Stay' }).click();
    await expect(page).toHaveURL(/\/operations/u);
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('123.45');
    // Repeated clicks join one question instead of stacking dialogs or navigations.
    const schedule = page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' });
    await schedule.click(); await schedule.click({ force: true }).catch(() => undefined);
    await expect(page.getByRole('dialog', { name: 'You have an unsent entry' })).toHaveCount(1);
    await dialog.getByRole('button', { name: 'Discard and leave' }).click();
    await page.waitForURL(/\/schedule/u);
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`);
    await expect(safeDrop(page).getByLabel('Amount', { exact: true })).toHaveValue('');
    // With nothing typed, links do not ask.
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await page.waitForURL(/\/schedule/u);
    await context.close();
  } finally { await pool.end(); }
});

test('setup forms ask before unsent typing is lost and forget it once it is saved', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Kept setup');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/administration?location=${a}&view=modules`);
    const label = page.getByLabel('New category label');
    await label.fill('Hot food');
    const schedule = page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' });
    await schedule.click();
    const dialog = page.getByRole('dialog', { name: 'You have an unsent entry' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('New sales category');
    await dialog.getByRole('button', { name: 'Stay' }).click();
    await expect(page).toHaveURL(/\/administration/u);
    await expect(label).toHaveValue('Hot food');
    // Saved: nothing is left to protect, so leaving does not ask.
    await page.getByRole('button', { name: 'Create Category' }).click();
    await expect(page.getByText('Hot food').last()).toBeVisible();
    await schedule.click();
    await expect(page).toHaveURL(/\/schedule/u);
    await context.close();
  } finally { await pool.end(); }
});
