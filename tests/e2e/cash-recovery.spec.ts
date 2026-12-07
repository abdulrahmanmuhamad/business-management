import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';
import { saveCashStart } from '../../packages/database/dist/index.js';

// FX-07 (UX-02): a cash pickup whose answer was lost after the server committed it is finished from "Saves to check"
// with its ORIGINAL command: the same idempotency key and the same body request_id the canonical cash writer keys its
// receipt on. One movement results; no replacement key is made and nothing is posted on reconnect by itself.
test('a lost cash pickup answer is finished once with its original key and request_id', async ({ browser }) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Cash recovery');
  const [a = ''] = target.locations;
  try {
    await saveCashStart(pool, { sessionId: target.owner.sessionId, locationId: a, startDate: new Date().toISOString().slice(0, 10), ones: 25_000, weekend: 0,
      expectedVersion: 0, reason: null });
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    const sent: { key: string; requestId: string }[] = [];
    let lose = true;
    await page.route((url) => url.pathname === '/api/v1/cash/pickups', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as { request_id?: string };
      sent.push({ key: route.request().headers()['idempotency-key'] ?? '', requestId: body.request_id ?? '' });
      if (!lose) { await route.continue(); return; }
      lose = false;
      const committed = await route.fetch();
      expect(committed.ok()).toBe(true);
      await route.abort('failed');
    });
    await page.goto(`/cash?location=${a}`);
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    const balance = page.getByRole('region', { name: "1's and 5's on hand" });
    await expect(balance).toContainText('$250.00');
    await balance.getByRole('button', { name: 'Record pickup' }).click();
    await page.getByRole('dialog', { name: /Record pickup/u }).getByRole('button', { name: 'Save pickup of $250.00' }).click();
    await expect(page.getByText(/may already be saved/u).first()).toBeVisible();
    await page.reload();
    await page.waitForTimeout(16_000);
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    const panel = page.getByRole('region', { name: 'Saves to check' });
    await expect(panel).toContainText('Cash pickup at');
    await panel.getByRole('button', { name: 'Check and finish' }).click();
    await expect(page.getByText('Confirmed: this cash pickup is saved, once.')).toBeVisible();
    // The re-send is the original command: same key, same body request_id.
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/u);
    const rows = await inspect.query<{ n: number }>("SELECT count(*)::int AS n FROM bm.cash_movements WHERE tenant_id=$1 AND from_location=$2 AND kind='pickup' AND state='active'",
      [target.tenantId, a]);
    expect(rows.rows[0]?.n).toBe(1);
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});

test('a different second pickup waits until the first uncertain one is known', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, `Cash wait ${randomUUID().slice(0, 4)}`);
  const [a = ''] = target.locations;
  try {
    await saveCashStart(pool, { sessionId: target.owner.sessionId, locationId: a, startDate: new Date().toISOString().slice(0, 10), ones: 25_000, weekend: 0,
      expectedVersion: 0, reason: null });
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    // No answer at all: the first save's outcome is unknown, and nothing reached the server.
    await page.route((url) => url.pathname === '/api/v1/cash/pickups', (route) => route.abort('failed'));
    await page.goto(`/cash?location=${a}`);
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    const balance = page.getByRole('region', { name: "1's and 5's on hand" });
    await balance.getByRole('button', { name: 'Record pickup' }).click();
    const sheet = page.getByRole('dialog', { name: /Record pickup/u });
    await sheet.getByRole('button', { name: 'Save pickup of $250.00' }).click();
    await expect(page.getByText(/may already be saved/u).first()).toBeVisible();
    await sheet.getByText('Part of it', { exact: true }).click();
    await sheet.getByRole('textbox', { name: 'Amount', exact: true }).fill('10');
    await sheet.getByRole('button', { name: 'Save pickup of $10.00' }).click();
    await expect(page.getByText(/earlier save of this entry has not been confirmed/u).first()).toBeVisible();
    await context.close();
  } finally { await pool.end(); }
});

test('an unsent pickup is kept when the sheet closes and after a reload, and forgotten once it is saved', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, `Cash keep ${randomUUID().slice(0, 4)}`);
  const [a = ''] = target.locations;
  try {
    await saveCashStart(pool, { sessionId: target.owner.sessionId, locationId: a, startDate: new Date().toISOString().slice(0, 10), ones: 25_000, weekend: 0,
      expectedVersion: 0, reason: null });
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.goto(`/cash?location=${a}`);
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    const balance = page.getByRole('region', { name: "1's and 5's on hand" });
    const open = async () => { await balance.getByRole('button', { name: 'Record pickup' }).click(); return page.getByRole('dialog', { name: /Record pickup/u }); };
    let sheet = await open();
    await sheet.getByText('Part of it', { exact: true }).click();
    await sheet.getByRole('textbox', { name: 'Amount', exact: true }).fill('12.40');
    await sheet.getByRole('textbox', { name: 'Note (optional)' }).fill('Bank run');
    await expect(sheet.getByRole('status').filter({ hasText: 'Draft saved' })).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: /Record pickup/u })).toHaveCount(0);
    // Reopened: the entry is back (Part of it, amount, note).
    sheet = await open();
    await expect(sheet.getByRole('textbox', { name: 'Amount', exact: true })).toHaveValue('12.40');
    await expect(sheet.getByRole('textbox', { name: 'Note (optional)' })).toHaveValue('Bank run');
    // After a reload it comes back from the online draft, marked as not posted.
    await page.reload();
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    sheet = await open();
    await expect(sheet.getByRole('textbox', { name: 'Amount', exact: true })).toHaveValue('12.40');
    await expect(sheet.getByRole('status').filter({ hasText: 'is back. It is not posted' })).toBeVisible();
    // Saved: the next pickup starts empty.
    await sheet.getByRole('button', { name: 'Save pickup of $12.40' }).click();
    await expect(page.getByText('Pickup saved.')).toBeVisible();
    sheet = await open();
    await expect(sheet.getByRole('textbox', { name: 'Note (optional)' })).toHaveValue('');
    await page.reload();
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    sheet = await open();
    await expect(sheet.getByRole('textbox', { name: 'Note (optional)' })).toHaveValue('');
    await context.close();
  } finally { await pool.end(); }
});

test('a controlled form with kept typing keeps the first value typed (starting balance saves what was typed)', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, `Cash first ${randomUUID().slice(0, 4)}`);
  const [a = ''] = target.locations;
  try {
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    const sent: string[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/api/v1/cash/start') && request.method() === 'POST') sent.push(request.postData() ?? ''); });
    await page.goto(`/cash?location=${a}`);
    const start = page.getByRole('region', { name: 'Set the starting balance' });
    // Regression (hosted run 47735104346): the first input event re-rendered the controlled field before React read it.
    await start.getByLabel("1's and 5's on hand").fill('250');
    await expect(start.getByLabel("1's and 5's on hand")).toHaveValue('250');
    await start.getByLabel('Weekend Safe Drop on hand').fill('0');
    await expect(start.getByLabel("1's and 5's on hand")).toHaveValue('250');
    await start.getByRole('button', { name: 'Start tracking' }).click();
    await expect(page.getByText('Tracking started.')).toBeVisible();
    expect(JSON.parse(sent[0] ?? '{}')).toMatchObject({ ones: 25_000, weekend: 0 });
    await page.getByRole('button', { name: "1's and 5's", exact: true }).click();
    await expect(page.getByRole('region', { name: "1's and 5's on hand" })).toContainText('$250.00');
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});

test('a recovery record that cannot be kept for this author is refused, records nothing, and the save is not sent', async ({ browser }) => {
  test.setTimeout(60_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const mine = await createHttpTenant(pool, `Intent scope ${randomUUID().slice(0, 4)}`), theirs = await createHttpTenant(pool, `Intent other ${randomUUID().slice(0, 4)}`);
  try {
    const context = await actorContext(browser, mine.owner, 'UTC');
    const headers = { 'content-type': 'application/json', origin: new URL(test.info().project.use.baseURL ?? 'http://localhost:3100').origin };
    const command = (location: string, kind = 'cash.pickup') => ({ location_id: location, kind, method: 'POST', path: '/api/v1/cash/pickups', body: { request_id: randomUUID() }, idempotency_key: randomUUID() });
    // Another business's location: the same refusal as any location this author cannot use; nothing is stored (FX-07).
    const other = await context.request.post('/api/v1/me/submission-intents', { headers, data: command(theirs.locations[0] ?? '') });
    expect(other.status()).toBe(404);
    expect(await other.json()).toMatchObject({ code: 'NOT_FOUND' });
    const stored = await inspect.query<{ n: number }>('SELECT count(*)::int AS n FROM bm.submission_intents WHERE tenant_id = ANY($1::uuid[])', [[mine.tenantId, theirs.tenantId]]);
    expect(stored.rows[0]?.n).toBe(0);
    // An unknown form is still refused as a bad request.
    expect((await context.request.post('/api/v1/me/submission-intents', { headers, data: command(mine.locations[0] ?? '', 'cash.unknown') })).status()).toBe(400);
    // Its own location: recorded as before.
    const own = await context.request.post('/api/v1/me/submission-intents', { headers, data: command(mine.locations[0] ?? '') });
    expect(own.status()).toBe(201);
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
