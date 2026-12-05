import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';
import { createDatabasePool, processOneMonthCopy, saveFuelLedgerDay, saveFuelLedgerSettings, setFuelLedgerStart, startMonthClosing } from '@bm/database';
import { readFileSync } from 'node:fs';

// Owner, 19 Nov 2026: Reports → Months. A month closes 36 hours after its last day; only the owner reopens it,
// with a reason and a passkey; it closes again on Close or after 24 hours (canvas board "Owner · Months").
// The stations here are on New York time: their month starts at local midnight, not UTC midnight (the first hours of a
// UTC month are still the previous month there).
const monthOf = (offset: number) => { const d = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 7)}-01T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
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

// Post-#190 audit FIN-07: each closed version of a month stays retrievable (migration 189).
test('Changes made while reopened show as version 2 with each value before and after, and download as a CSV', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Months [versions]');
  const station = target.locations[0], sessionId = target.owner.sessionId, closedDay = `${monthOf(-2).slice(0, 8)}05`;
  await saveFuelLedgerSettings(pool, { sessionId, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: 'none', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId, locationId: station, starts: (['regular', 'premium'] as const).map((product) => ({ product, start_date: monthOf(-3), opening: 5000 })) });
  await saveFuelLedgerDay(pool, { sessionId, locationId: station, businessDate: closedDay, entries: [{ product: 'regular', field: 'sold', value: 100 }] });
  await startMonthClosing(pool, sessionId);
  const c = await inspect.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
    await c.query('UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2', [monthOf(-3), target.tenantId]);
    await c.query(`INSERT INTO bm.month_reopenings (tenant_id, location_id, month, reason, managers_may_fix, opened_by, ends_at)
      VALUES ($1, $2, $3::date, 'Sold gallons typed wrong', false, $4, transaction_timestamp() + interval '24 hours')`, [target.tenantId, station, monthOf(-2), target.owner.userId]);
    await c.query('COMMIT');
  } finally { c.release(); }
  await saveFuelLedgerDay(pool, { sessionId, locationId: station, businessDate: closedDay, entries: [{ product: 'regular', field: 'sold', value: 120 }] });

  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  try {
    await owner.goto('/reports?view=months');
    const row = owner.getByRole('row', { name: new RegExp(label(monthOf(-2)), 'u') });
    await row.getByRole('button', { name: /changes?$/u }).first().click();
    const versions = owner.getByRole('list', { name: 'Versions of this month' });
    await expect(versions).toContainText('Version 1 · as it closed');
    await expect(versions).toContainText(/Version 2 · open now · reopened by .+ · "Sold gallons typed wrong"/u);
    await expect(owner.getByText('sold: 100 → 120').first()).toBeVisible();
    await owner.screenshot({ path: info.outputPath('months-versions.png'), fullPage: true });
    const download = owner.waitForEvent('download');
    await owner.getByRole('button', { name: 'Download change history (CSV)' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^month-change-history-\d{4}-\d{2}-.+\.csv$/u);
  } finally {
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});

// Audit FIN-D (interim), migration 194: each close keeps a frozen copy; a month with missing inputs is provisional.
test('A closed month keeps a frozen copy the owner downloads as closed, marked provisional when inputs were missing', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? '');
  const target = await createHttpTenant(pool, 'Months [copy]'), station = target.locations[0], month = monthOf(-2);
  const membership = (await inspect.query<{ id: string }>('SELECT id FROM bm.tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [target.tenantId, target.owner.userId])).rows[0]?.id;
  await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
    VALUES ($1,$2,'day',$3,$4,$5,'read',$6,'saved')`, [target.tenantId, station, month, target.owner.userId, membership,
    JSON.stringify({ total_sales: 1500, fuel_sales: 1000, merch_sales: 400, taxes: 100, discounts: 0, payment_out: 0, grades: [] })]);
  await startMonthClosing(pool, target.owner.sessionId);
  const c = await inspect.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
    await c.query("UPDATE bm.month_close_settings SET starts_with = $1::date, started_at = '2020-01-01' WHERE tenant_id = $2", [monthOf(-3), target.tenantId]);
    await c.query("UPDATE bm.month_copy_start SET starts_at = '2020-01-01'");
    await c.query('COMMIT');
  } finally { c.release(); }
  for (let i = 0; i < 40 && (await processOneMonthCopy(worker)).status !== 'idle'; i++);

  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  try {
    await owner.goto('/reports?view=months');
    const row = owner.getByRole('row', { name: new RegExp(label(month), 'u') });
    await row.getByRole('button', { name: 'Closed with missing inputs' }).first().click();
    const versions = owner.getByRole('list', { name: 'Versions of this month' });
    await expect(versions).toContainText(/Closed with missing inputs · missing: \d+ POS days/u);
    await owner.screenshot({ path: info.outputPath('months-copy-provisional.png'), fullPage: true });
    const download = owner.waitForEvent('download');
    await versions.getByRole('link', { name: 'Download as closed' }).first().click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^Month-as-closed-.+-v1\.zip$/u);
    const bytes = readFileSync(await file.path());
    expect(bytes.subarray(0, 2).toString()).toBe('PK');
    expect(bytes.toString('latin1')).toMatch(/SHA-256 of the kept numbers: [0-9a-f]{64}/u);
  } finally {
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end(), worker.end()]);
  }
});
