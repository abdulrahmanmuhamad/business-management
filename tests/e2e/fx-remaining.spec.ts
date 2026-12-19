import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';
import { openSafeDrop } from './transactions-helpers';

// Owner, 7 Dec 2026: the last engineering gaps of FX-07 (no save without its recovery record), FX-02 (Pay and cash
// settings name the field) and FX-06 (unsent typing on settings, time, pay and POS forms).
const origin = () => new URL(test.info().project.use.baseURL ?? 'http://localhost:3100').origin;

test('FX-07: when the recovery record cannot be kept, the money save is not sent', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-07 closed');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    const sent: string[] = [];
    page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith(`/locations/${a}/safe-drops`)) sent.push(request.url()); });
    await page.route((url) => url.pathname === '/api/v1/me/submission-intents', async (route) => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'NOT_FOUND', message: 'This save cannot be protected here, so it was not sent.' }) });
    });
    const form = page.locator('form#cash-entry');
    await form.getByLabel('Amount', { exact: true }).fill('64.20');
    await form.getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect(page.getByText(/Not sent: this save cannot be protected for you at this location\. Nothing was saved\./u).first()).toBeVisible();
    expect(sent).toEqual([]);
    // The typing is still there to try again.
    await expect(form.getByLabel('Amount', { exact: true })).toHaveValue('64.20');
    // An older server's "recorded: false" also stops the save.
    await page.unroute((url) => url.pathname === '/api/v1/me/submission-intents');
    await page.route((url) => url.pathname === '/api/v1/me/submission-intents', async (route) => {
      if (route.request().method() !== 'POST') { await route.continue(); return; }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: null, recorded: false }) });
    });
    await form.getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect(page.getByText(/Not sent: this form could not be prepared/u).first()).toBeVisible();
    expect(sent).toEqual([]);
    await context.close();
  } finally { await pool.end(); }
});

test('FX-02: Pay and cash settings refusals name the field', async ({ browser }) => {
  test.setTimeout(60_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-02 pay');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC');
    const headers = { 'content-type': 'application/json', origin: origin() };
    const rate = await context.request.post('/api/v1/pay/rate', { headers, data: { employee_location_id: crypto.randomUUID(), hourly_rate: '15,50', effective_from: '2026-02-30' } });
    expect(rate.status()).toBe(400);
    expect(await rate.json()).toMatchObject({ code: 'INVALID_REQUEST', message: 'Check the highlighted fields.',
      fields: { hourly_rate: 'Enter an hourly rate such as 15.50.', effective_from: 'Enter a valid date.' } });
    const settings = await context.request.put(`/api/v1/locations/${a}/cash-settings`, { headers,
      data: { alert_over_minor_units: '0', expected_version: 0, liquid_cash_label: null, pnc_safe_label: 'x'.repeat(41), reg_safe_label: null } });
    expect(settings.status()).toBe(400);
    expect(await settings.json()).toMatchObject({ fields: { alert_over_minor_units: 'Enter an amount above $0.00.', pnc_safe_label: 'Use 40 characters or fewer.' } });
    const advance = await context.request.post('/api/v1/me/advances', { headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
      data: { employee_location_id: crypto.randomUUID(), requested_amount: { currency: 'USD', minor_units: 'ten' }, requested_date: '2026-12-03' } });
    expect(advance.status()).toBe(400);
    expect(await advance.json()).toMatchObject({ fields: { requested_amount: 'Enter an amount above $0.00.' } });
    await context.close();
  } finally { await pool.end(); }
});

test('FX-06: unsent location settings are kept across a location switch and leaving asks first', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 settings');
  const [a = '', b = ''] = target.locations;
  const name = (page: Page) => page.getByLabel('Location name');
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/settings?location=${a}`);
    await name(page).fill('Park Circle (new sign)');
    const switcher = page.getByRole('form', { name: 'Location selection' });
    await switcher.getByRole('combobox').selectOption(b);
    await switcher.getByRole('button').click();
    const dialog = page.getByRole('dialog', { name: 'You have an unsent entry' });
    await expect(dialog).toContainText('Location settings');
    await dialog.getByRole('button', { name: 'Keep it and leave' }).click();
    await page.waitForURL(new RegExp(`location=${b}`, 'u'));
    await expect(name(page)).not.toHaveValue('Park Circle (new sign)');
    await switcher.getByRole('combobox').selectOption(a);
    await switcher.getByRole('button').click();
    await page.waitForURL(new RegExp(`location=${a}`, 'u'));
    await expect(name(page)).toHaveValue('Park Circle (new sign)');
    // A menu link asks; Stay keeps the typing.
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Stay' }).click();
    await expect(name(page)).toHaveValue('Park Circle (new sign)');
    await context.close();
  } finally { await pool.end(); }
});

test('FX-06: Hours clock-rule typing comes back after leaving the Setup tab, and leaving the page asks first', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'FX-06 hours');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/workforce?location=${a}`);
    const views = page.getByRole('navigation', { name: 'Hours views' });
    await views.getByRole('button', { name: 'Setup', exact: true }).click();
    const settings = page.getByRole('region', { name: 'Clock rules' });
    await settings.getByLabel('Counts as on time within (minutes)').fill('12');
    await views.getByRole('button', { name: 'Week', exact: true }).click();
    await expect(settings).toHaveCount(0);
    await views.getByRole('button', { name: 'Setup', exact: true }).click();
    await expect(settings.getByLabel('Counts as on time within (minutes)')).toHaveValue('12');
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Schedule' }).click();
    const leave = page.getByRole('dialog', { name: 'You have an unsent entry' });
    await expect(leave).toContainText('Hours settings');
    await leave.getByRole('button', { name: 'Stay' }).click();
    await expect(page).toHaveURL(/\/workforce/u);
    await context.close();
  } finally { await pool.end(); }
});
