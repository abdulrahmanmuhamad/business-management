import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { commitEntryPhotoContent, readFuelLedger, recordFuelLedgerDelivery, saveFuelLedgerSettings, setFuelLedgerStart, startEntryPhotoIntake, startMonthClosing } from '@bm/database';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 19 Nov 2026: each delivery at a buy-and-sell station gets its invoice cost (canvas board "Add the delivery invoice").
test('The owner opens a delivery with its cost missing, fixes a line the reader got wrong and saves the invoice cost', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Belair Crown');
  const station = target.locations[0], sessionId = target.owner.sessionId;
  const today = (await readFuelLedger(pool, { sessionId, locationId: station, throughDate: '2026-01-01' })).today;
  await saveFuelLedgerSettings(pool, { sessionId, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: 'none', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId, locationId: station, starts: (['regular', 'premium'] as const).map((product) => ({ product, start_date: `${today.slice(0, 8)}01`, opening: 5000 })) });
  const checksum = 'c'.repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: station, originalFilename: 'invoice.jpg', declaredMediaType: 'image/jpeg',
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: 'image/jpeg', actualByteSize: 4,
    actualChecksumSha256: checksum, storageProvider: 'local-private', storageKey: `tenants/${target.tenantId}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  const { record_id: record } = await recordFuelLedgerDelivery(pool, { sessionId, locationId: station, businessDate: today,
    items: [{ product: 'regular', gross: 6010, net: 6000 }, { product: 'premium', gross: 1302, net: 1300 }], photos: [intake.id] });
  // What the worker's reader found on the Howard Energy invoice (the premium amount read one cent high).
  const lines = [
    { kind: 'fuel', product: 'regular', gallons_e3: 6_000_000, price_e6: 2_420_500, amount_cents: 1_452_300 },
    { kind: 'fuel', product: 'premium', gallons_e3: 1_300_000, price_e6: 2_670_500, amount_cents: 347_166 },
    { kind: 'tax', label: 'MD motor fuel tax', gallons_e3: 7_300_000, price_e6: 466_000, amount_cents: 340_180 },
    { kind: 'tax', label: 'Federal excise tax', gallons_e3: 7_300_000, price_e6: 184_000, amount_cents: 134_320 }];
  const c = await inspect.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
    await c.query(`UPDATE bm.fuel_delivery_invoices SET read_state = 'read', supplier = 'Howard Energy', invoice_number = '2713017', due_date = $3::date + 7, lines = $2::jsonb,
      read = jsonb_build_object('supplier', 'Howard Energy', 'invoice_number', '2713017', 'due_date', $3::date + 7, 'total_cents', 2273965, 'lines', $2::jsonb)
      WHERE record_id = $1`, [record, JSON.stringify(lines), today]);
    await c.query('COMMIT');
  } finally { c.release(); }

  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  await owner.setViewportSize({ width: 1280, height: 980 });
  try {
    // The Fuel page lists the delivery under "Cost missing".
    await owner.goto(`/operations?location=${station}&module=fuel&date=${today}`);
    const missing = owner.getByRole('region', { name: 'Cost missing' });
    await expect(missing).toBeVisible();
    // Owner, 12 Dec 2026: the delivery's popup offers the cost invoice upload (read by the reader) and the invoice page.
    await owner.getByRole('button', { name: /delivered .*: show the invoice$/u }).first().click();
    const popup = owner.getByRole('dialog', { name: /^Delivery invoice · Regular/u });
    const costPanel = popup.getByRole('group', { name: 'Cost invoice', exact: true });
    await expect(costPanel.getByText('Cost missing')).toBeVisible();
    await expect(costPanel.getByText('Take photo', { exact: true })).toBeVisible();
    await expect(costPanel.getByText('Choose photos', { exact: true })).toBeVisible();
    await expect(costPanel.getByLabel('Cost invoice: choose photos', { exact: true })).toBeAttached();
    await expect(costPanel.getByRole('link', { name: 'Add the invoice cost' })).toHaveAttribute('href', `/operations/invoice?location=${station}&record=${record}`);
    await expect(popup.getByText('Add delivery photos', { exact: true })).toBeVisible();
    await owner.screenshot({ path: info.outputPath('fuel-popup-cost-invoice.png') });
    await popup.getByRole('button', { name: 'Close', exact: true }).click();
    await missing.getByRole('link', { name: 'Add the invoice cost' }).click();

    const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(new Date(`${today}T00:00:00Z`));
    await expect(owner.getByRole('heading', { level: 1, name: /^Delivery invoice · / })).toBeVisible();
    // PR 2 (23 Nov 2026): the delivery invoice (everyone with Fuel) and the cost invoice (owners, partners, managers) are kept apart.
    await expect(owner.getByRole('heading', { level: 2, name: 'Delivery invoice', exact: true })).toBeVisible();
    await expect(owner.getByText('Everyone with Fuel access')).toBeVisible();
    await expect(owner.getByRole('heading', { level: 2, name: 'Cost invoice' })).toBeVisible();
    await expect(owner.getByText('No cost invoice photo yet')).toBeVisible();
    await expect(owner.getByLabel('Cost invoice: choose file or PDF')).toBeAttached();
    await expect(owner.getByRole('link', { name: 'Back to Fuel' })).toBeVisible();
    await expect(owner.getByText(`A delivery was recorded at Belair Crown location A on ${day} (87: 6,000 gal · 93: 1,300 gal). Upload the invoice and add the cost.`)).toBeVisible();
    await expect(owner.getByLabel('Supplier')).toHaveValue('Howard Energy');
    await expect(owner.getByLabel('Invoice number')).toHaveValue('2713017');
    await expect(owner.getByLabel('Regular (87) gallons')).toHaveValue('6,000');
    await expect(owner.getByLabel('Tax or fee 1 gallons')).toHaveValue('7,300 gal');
    await expect(owner.getByLabel('Regular (87) price per gallon')).toHaveValue('$2.4205');
    await expect(owner.getByLabel('Tax or fee 1 name')).toHaveValue('MD motor fuel tax');
    await expect(owner.getByLabel('Tax or fee 1 rate')).toHaveValue('$0.4660');
    await expect(owner.getByText('The invoice total reads $22,739.65')).toBeVisible();
    await expect(owner.getByText('gallons match the delivery (7,300)')).toBeVisible();
    await expect(owner.getByText('Total $22,739.66')).toBeVisible();

    // Fix the premium amount from the paper: the totals match, and the reading stays visible beside the fix.
    await owner.getByLabel('Premium (93) amount').fill('$3,471.65');
    await expect(owner.getByText('Matches the invoice total')).toBeVisible();
    await expect(owner.getByText('Total $22,739.65')).toBeVisible();
    await expect(owner.getByText('Read $3,471.66')).toBeVisible();
    await owner.screenshot({ path: info.outputPath('fuel-invoice.png'), fullPage: true });

    // A fee line added by hand, then removed again by clearing it.
    await owner.getByRole('button', { name: '+ Add a tax or fee line' }).click();
    await owner.getByLabel('Tax or fee 3 name').fill('Delivery fee');
    await owner.getByRole('button', { name: 'Save invoice cost' }).click();
    await expect(owner.getByRole('alert').filter({ hasText: 'Check the lines' })).toBeVisible();
    await owner.getByLabel('Tax or fee 3 name').fill('');
    await owner.getByLabel('Note (optional)').fill('Premium amount checked against the paper.');
    await owner.getByRole('button', { name: 'Save invoice cost' }).click();
    await expect(owner.getByText('Invoice cost saved.')).toBeVisible();
    await expect(owner.getByText(/Upload the invoice and add the cost/u)).toHaveCount(0);
    await expect(owner.getByText(/^Saved by /u)).toBeVisible();

    // Back on the Fuel page the delivery is no longer missing its cost.
    await owner.goto(`/operations?location=${station}&module=fuel&date=${today}`);
    await expect(owner.getByRole('heading', { name: 'Fuel', exact: true }).first()).toBeVisible();
    await expect(owner.getByRole('region', { name: 'Cost missing' })).toHaveCount(0);
    // It stays reachable from the Fuel page under "Delivery invoices".
    const invoices = owner.getByRole('region', { name: 'Delivery invoices' });
    await expect(invoices.getByText('$22,739.65')).toBeVisible();
    await expect(invoices.getByRole('link', { name: /^Open the invoice of the delivery on / })).toHaveAttribute('href', `/operations/invoice?location=${station}&record=${record}`);
  } finally {
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});

// Post-#190 audit: while the owner has reopened a closed month, the invoice cost form is offered again.
test('A closed month locks the invoice cost; reopened, the owner fixes it and is told it is listed for the accountant', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Belair Reopen');
  const station = target.locations[0], sessionId = target.owner.sessionId;
  const today = (await readFuelLedger(pool, { sessionId, locationId: station, throughDate: '2026-01-01' })).today;
  const monthOf = (offset: number) => { const d = new Date(`${today}T12:00:00Z`); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };
  await saveFuelLedgerSettings(pool, { sessionId, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: 'none', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId, locationId: station, starts: (['regular', 'premium'] as const).map((product) => ({ product, start_date: monthOf(-3), opening: 5000 })) });
  const checksum = 'c'.repeat(64);
  const intake = await startEntryPhotoIntake(pool, { sessionId, locationId: station, originalFilename: 'invoice.jpg', declaredMediaType: 'image/jpeg',
    declaredByteSize: 4, declaredChecksumSha256: checksum, idempotencyKey: randomUUID() });
  await commitEntryPhotoContent(pool, { sessionId, evidenceId: intake.id, expectedEvidenceVersion: 1, objectVersion: 1, actualMediaType: 'image/jpeg', actualByteSize: 4,
    actualChecksumSha256: checksum, storageProvider: 'local-private', storageKey: `tenants/${target.tenantId}/evidence/${intake.id}/versions/1/original`, idempotencyKey: randomUUID() });
  const { record_id: record } = await recordFuelLedgerDelivery(pool, { sessionId, locationId: station, businessDate: monthOf(-2),
    items: [{ product: 'regular', gross: 1005, net: 1000 }], photos: [intake.id] });
  await startMonthClosing(pool, sessionId);
  const c = await inspect.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
    await c.query('UPDATE bm.month_close_settings SET starts_with = $1::date WHERE tenant_id = $2', [monthOf(-3), target.tenantId]);
    await c.query('COMMIT');
  } finally { c.release(); }

  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  await owner.setViewportSize({ width: 1280, height: 980 });
  try {
    await owner.goto(`/operations/invoice?location=${station}&record=${record}`);
    await expect(owner.getByText('This month is closed. Only the owner can reopen it (Reports, Months).')).toBeVisible();
    await expect(owner.getByRole('button', { name: 'Save invoice cost' })).toHaveCount(0);

    const c2 = await inspect.connect();
    try {
      await c2.query('BEGIN'); await c2.query('SET LOCAL ROLE bm_queue_executor');
      await c2.query(`INSERT INTO bm.month_reopenings (tenant_id, location_id, month, reason, managers_may_fix, opened_by, ends_at)
        VALUES ($1, $2, $3::date, 'Invoice arrived late', false, $4, transaction_timestamp() + interval '24 hours')`, [target.tenantId, station, monthOf(-2), target.owner.userId]);
      await c2.query('COMMIT');
    } finally { c2.release(); }
    await owner.reload();
    await expect(owner.getByText(/This month is reopened until .+\. You can fix the cost now; the change is listed for the accountant\./u)).toBeVisible();
    await owner.getByLabel('Supplier').fill('Howard Energy');
    await owner.getByLabel('Invoice number').fill('2713099');
    await owner.getByLabel('Regular (87) gallons').fill('1,000');
    await owner.getByLabel('Regular (87) price per gallon').fill('2.4205');
    await owner.getByLabel('Regular (87) amount').fill('$2,420.50');
    await owner.screenshot({ path: info.outputPath('fuel-invoice-reopened.png'), fullPage: true });
    await owner.getByRole('button', { name: 'Save invoice cost' }).click();
    await expect(owner.getByText('Invoice cost saved.')).toBeVisible();
  } finally {
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
