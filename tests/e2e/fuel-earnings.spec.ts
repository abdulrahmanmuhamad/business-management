import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 19 Nov 2026: Settings → Fuel. Each station buys and sells its fuel or earns a commission per gallon
// (canvas board "Station fuel setup").
const monthOf = (offset: number) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
const long = (month: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${month}T00:00:00Z`));

test('The owner switches a station to commission and sets a rate per grade', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Fuel [earn]');
  const station = target.locations[0];
  const c = await inspect.connect();
  try {
    // This station sells Regular, Mid grade (no own tank), Premium and Diesel.
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
    await c.query(`INSERT INTO bm.fuel_ledger_settings (tenant_id, location_id, version, diesel_enabled, mid_mode, updated_by)
      VALUES ($1, $2, 1, true, 'split', $3)`, [target.tenantId, station, target.owner.userId]);
    await c.query('COMMIT');
  } finally { c.release(); }
  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  await owner.setViewportSize({ width: 1280, height: 980 });
  try {
    // From Settings.
    await owner.goto(`/settings?location=${station}`);
    await owner.getByRole('link', { name: 'Open How we earn from gas' }).click();
    await expect(owner.getByRole('heading', { name: 'Fuel · Fuel [earn] location A', level: 1 })).toBeVisible();
    await expect(owner.getByRole('link', { name: 'Back to Location settings' })).toBeVisible();
    await expect(owner.getByRole('radio', { name: /We buy and sell the fuel/u })).toBeChecked();
    await expect(owner.getByRole('heading', { name: /Commission per gallon/u })).toHaveCount(0);
    await owner.screenshot({ path: info.outputPath('fuel-buy-sell.png'), fullPage: true });

    // Commission from the start of this month, with rates for every grade.
    await owner.getByRole('radio', { name: /We earn a commission per gallon/u }).check();
    const starting = owner.getByLabel('Starting');
    await expect(starting).toHaveValue(monthOf(1));
    await starting.selectOption(monthOf(0));
    const rows = owner.getByRole('row');
    await expect(rows.nth(1)).toContainText('Regular (87)');
    await expect(rows.nth(2)).toContainText('Mid-grade (89)');
    await expect(rows.nth(3)).toContainText('Premium (93)');
    await expect(rows.nth(4)).toContainText('Diesel');
    await owner.getByLabel('New Regular rate').fill('$0.08');
    await owner.getByLabel('New Mid-grade rate').fill('0.09');
    await owner.getByLabel('New Premium rate').fill('0.1');
    await owner.getByLabel('New Diesel rate').fill('0.07');
    await owner.getByRole('button', { name: 'Save fuel setup' }).click();
    await expect(owner.getByRole('alert').filter({ hasText: 'Pick when the new rates start.' })).toBeVisible();
    await owner.getByLabel('New rates start').fill(monthOf(0));
    await owner.getByRole('button', { name: 'Save fuel setup' }).click();
    await expect(owner.getByText('Fuel setup saved.')).toBeVisible();
    await expect(owner.getByLabel('Starting')).toContainText(`Since ${long(monthOf(0))} (now)`);
    await expect(owner.getByRole('row', { name: /Regular \(87\)/u })).toContainText('$0.0800');
    await expect(owner.getByRole('row', { name: /Diesel/u })).toContainText('$0.0700');

    // A new Regular rate from next month: today's rate stays, the new one shows as coming.
    await owner.getByLabel('New Regular rate').fill('0.085');
    await owner.getByLabel('New rates start').fill(monthOf(1));
    await owner.getByRole('button', { name: 'Save fuel setup' }).click();
    await expect(owner.getByRole('row', { name: /Regular \(87\)/u })).toContainText(/\$0\.0800\$0\.0850 from/u);

    // Plan a switch back to buy and sell next month, then cancel it.
    await owner.getByRole('radio', { name: /We buy and sell the fuel/u }).check();
    await owner.getByRole('button', { name: 'Save fuel setup' }).click();
    await expect(owner.getByText(`Planned: from ${long(monthOf(1))}, we buy and sell the fuel.`)).toBeVisible();
    await owner.screenshot({ path: info.outputPath('fuel-commission.png'), fullPage: true });
    await owner.getByRole('button', { name: 'Cancel this change' }).click();
    await expect(owner.getByText(/Planned: from/u)).toHaveCount(0);
    await expect(owner.getByRole('radio', { name: /We earn a commission per gallon/u })).toBeChecked();
  } finally {
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
