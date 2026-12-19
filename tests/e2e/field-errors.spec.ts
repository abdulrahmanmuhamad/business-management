import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';
import { openSafeDrop } from './transactions-helpers';
import { saveCashStart } from '../../packages/database/dist/index.js';

// FX-02 / UX-07: a refused save names the person's own fields. The form marks them, moves focus to the first, keeps
// every typed value, and lets the person fix it and send again.
const safeDrop = (page: Page) => page.locator('form#cash-entry');

test('a refused Safe Drop marks the named field, focuses it and keeps what was typed', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Field errors');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    await expect(page.getByText('Loading operations records...')).toHaveCount(0);
    const amount = safeDrop(page).getByLabel('Amount', { exact: true }), notes = safeDrop(page).getByLabel('Note', { exact: true });
    await amount.fill('45.10');
    // The form does not cap notes; the server does (4000). This is a refusal the form cannot catch first.
    await notes.fill('n'.repeat(4001));
    const reply = page.waitForResponse((response) => response.url().endsWith('/safe-drops') && response.request().method() === 'POST');
    await safeDrop(page).getByRole('button', { name: 'Save Safe Drop' }).click();
    const refused = await reply;
    expect(refused.status()).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'INVALID_REQUEST', message: 'Keep the notes to 4000 characters or fewer.',
      fields: { notes: 'Keep the notes to 4000 characters or fewer.' } });
    // The named field is marked, announced through its validity message and focused; values are untouched.
    await expect(notes).toBeFocused();
    await expect(notes).toHaveAttribute('aria-invalid', 'true');
    expect(await notes.evaluate((element: HTMLTextAreaElement) => element.validationMessage)).toBe('Keep the notes to 4000 characters or fewer.');
    await expect(amount).toHaveValue('45.10');
    expect((await notes.inputValue()).length).toBe(4001);
    await expect(amount).not.toHaveAttribute('aria-invalid', 'true');
    // The page message says what to do. A refusal the person can fix needs no support reference on screen (the attempt
    // is still traced server-side under its x-bm-request-id).
    expect(refused.headers()['x-bm-request-id']).toMatch(/^[0-9a-f-]{36}$/u);
    await expect(page.getByRole('status').filter({ hasText: 'Keep the notes to 4000 characters or fewer.' }).or(
      page.getByRole('alert').filter({ hasText: 'Keep the notes to 4000 characters or fewer.' })).first()).toBeAttached();
    // Editing the field clears the mark at once.
    await notes.fill('Evening drop');
    await expect(notes).not.toHaveAttribute('aria-invalid', 'true');
    expect(await notes.evaluate((element: HTMLTextAreaElement) => element.validationMessage)).toBe('');
    await context.close();
  } finally { await pool.end(); }
});

test('a server mark never blocks trying again without editing', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Field errors retry');
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/operations?location=${a}&date=2026-12-03&module=cash`); await openSafeDrop(page);
    await safeDrop(page).getByLabel('Amount', { exact: true }).fill('45.10');
    await safeDrop(page).getByLabel('Note', { exact: true }).fill('n'.repeat(4001));
    let posts = 0;
    page.on('request', (request) => { if (request.url().endsWith('/safe-drops') && request.method() === 'POST') posts += 1; });
    await safeDrop(page).getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect(safeDrop(page).getByLabel('Note', { exact: true })).toHaveAttribute('aria-invalid', 'true');
    // Pressing Save again sends again (the server decides again); the browser does not swallow the attempt.
    await safeDrop(page).getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect.poll(() => posts).toBe(2);
    await context.close();
  } finally { await pool.end(); }
});

test('a cash pickup refused because the money changed meanwhile marks the amount and keeps the typing', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Field errors cash');
  const [a = ''] = target.locations;
  try {
    await saveCashStart(pool, { sessionId: target.owner.sessionId, locationId: a, startDate: new Date().toISOString().slice(0, 10), ones: 25_000, weekend: 0,
      expectedVersion: 0, reason: null });
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/cash?location=${a}`);
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    await page.getByRole('region', { name: "1's and 5's on hand" }).getByRole('button', { name: 'Record pickup' }).click();
    const sheet = page.getByRole('dialog', { name: /Record pickup/u });
    await sheet.getByText('Part of it', { exact: true }).click();
    const amount = sheet.getByRole('textbox', { name: 'Amount', exact: true });
    await amount.fill('200');
    // Meanwhile someone else picks up $100 (only $150 is left on hand).
    const headers = { 'content-type': 'application/json', origin: new URL(test.info().project.use.baseURL ?? 'http://localhost:3100').origin, 'idempotency-key': randomUUID() };
    expect((await context.request.post('/api/v1/cash/pickups', { headers, data: { request_id: randomUUID(), location_id: a, kind: 'ones', cents: 10_000, full: false, note: null } })).ok()).toBe(true);
    const reply = page.waitForResponse((response) => response.url().endsWith('/api/v1/cash/pickups') && response.request().method() === 'POST');
    await sheet.getByRole('button', { name: 'Save pickup of $200.00' }).click();
    const refused = await reply;
    expect(refused.status()).toBe(422);
    expect(await refused.json()).toMatchObject({ code: 'INVALID_FIELDS', fields: { cents: 'That is more than what is on hand.' } });
    await expect(amount).toBeFocused();
    await expect(amount).toHaveAttribute('aria-invalid', 'true');
    await expect(amount).toHaveValue('200');
    await context.close();
  } finally { await pool.end(); }
});
