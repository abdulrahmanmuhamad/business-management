import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { createRequire } from 'node:module';
import type ExcelJSModule from 'exceljs';
import { resolve } from 'node:path';
import { correctPayout, createPayout, inviteAccountant, redeemEnrollmentInvitation, saveVendor } from '@bm/database';
import { actorContext, createHttpTenant, inspectionPool, runtimePool, type HttpActor } from './bm013-http-helpers';

// exceljs is the web app's dependency.
const ExcelJS = createRequire(resolve('apps/web/package.json'))('exceljs') as typeof ExcelJSModule;

// Owner, 20 Nov 2026: the accountant's own pages (canvas boards Main, Phone, Payouts, AcctFuel, Changes, Exports).
test('The accountant reads the month side by side, opens payouts and fuel, sees a change after his download and downloads Excel', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Acct pages');
  const [liberty, park, dolfield] = target.locations, owner = target.owner;
  // Last month on the stations' New York clock (the first hours of a UTC month are still the previous month there).
  // Last month on the stations' New York clock; a month closes 36 hours after it ends (the 2nd at noon), so before that
  // the month before it is the last closed one.
  const nyNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const back = nyNow.getDate() === 1 || (nyNow.getDate() === 2 && nyNow.getHours() < 12) ? 2 : 1;
  const now = new Date(Date.UTC(nyNow.getFullYear(), nyNow.getMonth(), 15)), prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  const month = prev.toISOString().slice(0, 7), days = new Date(Date.UTC(prev.getUTCFullYear(), prev.getUTCMonth() + 1, 0)).getUTCDate();
  const monthName = prev.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long' });
  const day = (n: number) => `${month}-${String(n).padStart(2, '0')}`;
  await inspect.query("UPDATE bm.locations SET name = CASE id WHEN $2 THEN 'Liberty' WHEN $3 THEN 'Park' ELSE 'Dolfield' END, location_type = 'gas_station', timezone = 'America/New_York' WHERE tenant_id = $1",
    [target.tenantId, liberty, park]);

  // Liberty and Dolfield buy and sell; Park earns a commission.
  await inspect.query("INSERT INTO bm.fuel_earning_models (tenant_id,location_id,starts_on,model,set_by) VALUES ($1,$2,'2026-01-01','commission',$3)", [target.tenantId, park, owner.userId]);
  await inspect.query(`INSERT INTO bm.fuel_commission_rates (tenant_id,location_id,product,starts_on,rate_e4,set_by)
    VALUES ($1,$2,'regular','2026-01-01',800,$3), ($1,$2,'premium','2026-01-01',1000,$3)`, [target.tenantId, park, owner.userId]);
  for (let n = 1; n <= days; n += 1) {
    for (const [loc, scale] of [[liberty, 1], [park, 0.6], [dolfield, 0.8]] as const) {
      if (loc === park && (n === 14 || n === 15)) continue;
      const merch = Math.round((180000 + n * 1371) * scale), fuel = Math.round((420000 + n * 2311) * scale), taxes = Math.round(merch * 0.06);
      await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
        VALUES ($1,$2,'day',$3,$4,$5,'read',$6,'saved')`, [target.tenantId, loc, day(n), owner.userId, owner.membershipId,
        JSON.stringify({ total_sales: merch + fuel + taxes, fuel_sales: fuel, merch_sales: merch, taxes, discounts: 0, payment_out: 0, grades: [] })]);
      await inspect.query(`INSERT INTO bm.fuel_ledger_days (tenant_id,location_id,business_date,product,sold,updated_by)
        VALUES ($1,$2,$3,'regular',$4,$6), ($1,$2,$3,'premium',$5,$6)`, [target.tenantId, loc, day(n), Math.round((880 + n * 3) * scale), Math.round((190 + n) * scale), owner.userId]);
    }
  }
  // Deliveries: Howard Energy invoices at Liberty (one still without its cost) and at Dolfield.
  const deliver = async (loc: string, n: number, cost: boolean) => {
    const record = randomUUID();
    await inspect.query(`INSERT INTO bm.fuel_ledger_deliveries (tenant_id,id,location_id,business_date,product,gross,net,created_by,updated_by,record_id)
      VALUES ($1,$2,$3,$4,'regular',6010,6000,$5,$5,$6), ($1,$7,$3,$4,'premium',1302,1300,$5,$5,$6)`, [target.tenantId, randomUUID(), loc, day(n), owner.userId, record, randomUUID()]);
    if (cost) await inspect.query(`UPDATE bm.fuel_delivery_invoices SET cost_state='saved', supplier='Howard Energy', invoice_number=$3, total_cents=2273965, lines=$4::jsonb
      WHERE tenant_id=$1 AND record_id=$2`, [target.tenantId, record, `27130${n}`, JSON.stringify([
      { kind: 'fuel', product: 'regular', gallons_e3: 6_000_000, price_e6: 2_420_500, amount_cents: 1_452_300 },
      { kind: 'fuel', product: 'premium', gallons_e3: 1_300_000, price_e6: 2_670_500, amount_cents: 347_165 },
      { kind: 'tax', label: 'MD motor fuel tax', gallons_e3: 7_300_000, price_e6: 466_000, amount_cents: 340_180 },
      { kind: 'tax', label: 'Federal excise tax', gallons_e3: 7_300_000, price_e6: 184_000, amount_cents: 134_320 }])]);
  };
  await deliver(liberty, 6, true); await deliver(liberty, 20, true); await deliver(liberty, 27, false); await deliver(dolfield, 9, true);

  // Postgres 18 (CI) runs a deferred check as the role that queued it; Postgres 16 (local) runs it at COMMIT as bm_app.
  // On older servers, give the deferred check functions Postgres 18's behaviour.
  if (Number((await inspect.query<{ v: string }>("SELECT current_setting('server_version_num') v")).rows[0]?.v ?? '180000') < 180000) {
    const c = await inspect.connect();
    try {
      await c.query('BEGIN'); await c.query('SET LOCAL ROLE bm_queue_executor');
      const fns = await c.query<{ f: string }>(`SELECT DISTINCT t.tgfoid::regprocedure::text f FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tginitdeferred AND NOT p.prosecdef AND pg_get_userbyid(p.proowner) = 'bm_queue_executor'`);
      for (const row of fns.rows) await c.query(`ALTER FUNCTION ${row.f} SECURITY DEFINER`);
      await c.query('COMMIT');
    } finally { c.release(); }
  }
  // Payouts; the Maintenance one is corrected later (the change after the month closed).
  const maintenance = (await saveVendor(pool, { sessionId: owner.sessionId, vendorId: null, name: 'Maintenance', locationIds: [...target.locations], joinExisting: false, key: randomUUID() })).vendor;
  const metro = (await saveVendor(pool, { sessionId: owner.sessionId, vendorId: null, name: 'Metro Snacks', locationIds: [...target.locations], joinExisting: false, key: randomUUID() })).vendor;
  const pay = (loc: string, n: number, cents: number, more: object) => createPayout(pool, { sessionId: owner.sessionId, locationId: loc, occurredAt: `${day(n)}T12:00:00-04:00`,
    shiftAssignmentId: null, method: 'Cash', purpose: 'Vendor', amount: { currency: 'USD', minorUnits: String(cents) }, idempotencyKey: randomUUID(), ...more });
  const fixed = await pay(liberty, 22, 124000, { method: 'Check', checkNumber: '1184', vendor: { kind: 'permanent', vendorId: maintenance.id }, invoiceNumber: 'INV-20817', notes: 'Fixed pump 3 nozzle' });
  await pay(liberty, 30, 61240, { vendor: { kind: 'permanent', vendorId: metro.id }, invoiceNumber: 'MS-8812', notes: 'Merchandise' });
  await pay(park, 20, 9600, { vendor: { kind: 'other', otherName: 'Ice Express' }, invoiceNumber: '4471' });
  await pay(dolfield, 18, 64000, { vendor: { kind: 'permanent', vendorId: maintenance.id }, invoiceNumber: 'MW-118', notes: 'Car wash pump' });
  await pay(dolfield, 30, 18000, { purpose: 'Owner Expense', notes: 'Office supplies' });
  await correctPayout(pool, { sessionId: owner.sessionId, locationId: liberty, recordId: fixed.id, expectedVersion: fixed.version, occurredAt: `${day(22)}T12:00:00-04:00`,
    method: 'Check', checkNumber: '1184', purpose: 'Vendor', amount: { currency: 'USD', minorUnits: '142000' }, vendor: { kind: 'permanent', vendorId: maintenance.id },
    invoiceNumber: 'INV-20817', notes: 'Fixed pump 3 nozzle', idempotencyKey: randomUUID() });
  await inspect.query(`INSERT INTO bm.ebt_entries (tenant_id,id,location_id,business_date,position,shift_label,amount_cents,created_by,updated_by)
    VALUES ($1,$2,$3,$4,1,'Morning',321000,$5,$5)`, [target.tenantId, randomUUID(), liberty, day(4), owner.userId]);

  // The accountant: the whole LLC, every area but employee pay.
  const email = `acct-pages-${randomUUID()}@example.invalid`;
  const invited = await inviteAccountant(pool, { sessionId: owner.sessionId, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [target.legalEntityId], locations: [], areas: ['sales', 'fuel', 'payouts', 'receipts', 'cash', 'lottery_ebt'], show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true, name = 'Adam Accountant' WHERE email = $1 RETURNING id", [email]);
  const accountantId = user.rows[0]?.id ?? '';
  const sessionId = randomUUID(), sessionToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [sessionId, accountantId, sessionToken]);
  await redeemEnrollmentInvitation(pool, sessionId, invited.secret, randomUUID());
  const accountant: HttpActor = { userId: accountantId, sessionId, sessionToken, employeeLocationIds: [] };

  // The month closed; he downloaded it; the owner reopened it and fixed the Maintenance payout.
  const access = await inspect.query<{ id: string }>('SELECT id FROM bm.accountant_access WHERE tenant_id = $1 AND user_id = $2', [target.tenantId, accountantId]);
  await inspect.query("INSERT INTO bm.accountant_downloads (tenant_id,access_id,file,location_ids,from_date,through_date,downloaded_at) VALUES ($1,$2,'month',$3,$4,$5,now() - interval '1 day')",
    [target.tenantId, access.rows[0]?.id, [...target.locations], day(1), day(days)]);
  const reopening = randomUUID();
  await inspect.query(`INSERT INTO bm.month_reopenings (tenant_id,id,location_id,month,reason,opened_by,opened_at,ends_at,closed_at,closed_by)
    VALUES ($1,$2,$3,$4,'Wrong amount typed, invoice says 1,420.',$5,now() - interval '2 hours',now() + interval '22 hours',now() - interval '1 hour',$5)`, [target.tenantId, reopening, liberty, day(1), owner.userId]);
  await inspect.query(`INSERT INTO bm.closed_month_changes (tenant_id,location_id,month,business_date,reopening_id,area,record_type,record_id,operation,actor_id,before,after,changed_at)
    SELECT $1,$2,$3,$4,$5,'payouts','operation_record_revisions',b.id,'UPDATE',$6,to_jsonb(b),to_jsonb(a),now() - interval '90 minutes'
      FROM bm.operation_record_revisions b JOIN bm.operation_record_revisions a ON a.tenant_id = b.tenant_id AND a.operation_record_id = b.operation_record_id AND a.version = 2
     WHERE b.tenant_id = $1 AND b.operation_record_id = $7 AND b.version = 1`, [target.tenantId, liberty, day(1), day(22), reopening, owner.userId, fixed.id]);
  await inspect.query('INSERT INTO bm.month_close_settings (tenant_id,starts_with) VALUES ($1,$2)', [target.tenantId, day(1)]);

  const context = await actorContext(browser, accountant), page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 980 });
  const shot = async (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  try {
    // Summary: his three stations side by side, the month closed, and the change after his download.
    // The page opens at last month; before last month has closed (the 1st and the morning of the 2nd) it is asked for the closed one.
    await page.goto(back === 1 ? '/accountant' : `/accountant?when=${month}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Summary' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Where' })).toHaveValue('all');
    await expect(page.getByRole('combobox', { name: 'When' })).toHaveValue(month);
    await expect(page.getByText(`${monthName} is closed · since`)).toBeVisible();
    await expect(page.getByText(`${monthName} changed after your download.`)).toBeVisible();
    await expect(page.getByText(/1 change at Liberty on .*: a vendor payout went from \$1,240\.00 to \$1,420\.00\./u)).toBeVisible();
    const table = page.getByRole('table');
    await expect(table.getByRole('columnheader')).toHaveText([`${monthName} ${prev.getUTCFullYear()}`, 'Dolfield', 'Liberty', 'Park', 'Total']);
    await expect(table.getByRole('row', { name: /^Gas sales \(buy & sell stations\)/u }).getByRole('cell').nth(2)).toHaveText('—');
    await expect(table.getByRole('row', { name: /^Deliveries missing a cost/u }).getByRole('cell')).toHaveText(['0', '1', '—', '1']);
    await expect(table.getByRole('row', { name: /^Vendors/u }).getByRole('cell').last()).toHaveText('$2,768.40');
    await expect(page.getByText(/Park is missing the checked POS day report for 2 days/u)).toBeVisible();
    await shot('summary');

    // Phone: the header with Menu, cards instead of the table.
    await page.setViewportSize({ width: 390, height: 980 });
    await expect(page.getByRole('button', { name: 'Menu' })).toBeVisible();
    await expect(page.getByRole('link', { name: /1 change after your download/u })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Money out' })).toBeVisible();
    await shot('summary-phone');
    await page.getByRole('button', { name: 'Menu' }).click();
    await expect(page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: 'Payouts' })).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 980 });

    // Payouts: a click shows the payout and its change after the month closed.
    await page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: 'Payouts' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Payouts' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'All · 5' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('row', { name: /Maintenance.*INV-20817/u }).click();
    const aside = page.getByRole('complementary', { name: 'Selected payout' });
    await expect(aside.getByRole('heading', { name: 'Maintenance' })).toBeVisible();
    await expect(aside.getByText('Check #1184')).toBeVisible();
    await expect(aside.getByText(/after .* closed: \$1,240\.00 → \$1,420\.00\. Reason: "Wrong amount typed, invoice says 1,420\."/u)).toBeVisible();
    await page.getByRole('button', { name: 'Vendors · 4' }).click();
    await expect(page.getByText('4 payouts · fuel is never paid here')).toBeVisible();
    await expect(page.getByRole('region', { name: /Paid per vendor/u }).getByText('"Other" (not in list)')).toBeVisible();
    await shot('payouts');

    // Fuel: buy-and-sell stations with their invoice cost; Park's commission.
    await page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: 'Fuel' }).click();
    await expect(page.getByRole('heading', { name: 'Stations where we buy and sell' })).toBeVisible();
    await expect(page.getByRole('row', { name: /^Liberty/u })).toContainText('1 cost missing');
    await expect(page.getByRole('heading', { name: 'Stations where we earn a commission' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Park · grade' })).toBeVisible();
    await page.getByText(/· Dolfield ·/u).click();
    await expect(page.getByRole('cell', { name: 'MD motor fuel tax' })).toBeVisible();
    await shot('fuel');

    // Changes: the payout change, marked as read, unread again (Codex NTF-05), then read.
    await page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: /Changes/u }).click();
    await expect(page.getByRole('link', { name: 'Not read · 1' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('heading', { level: 2, name: `${monthName} · Liberty · Vendor payout to Maintenance` })).toBeVisible();
    await expect(page.getByText('Maintenance +$180.00')).toBeVisible();
    await shot('changes');
    await page.getByRole('button', { name: 'Mark as read' }).click();
    await expect(page.getByRole('link', { name: 'Not read · 0' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark as read' })).toHaveCount(0);
    await page.getByRole('link', { name: 'All · 1' }).click();
    await page.getByRole('button', { name: 'Mark as unread' }).click();
    await expect(page.getByRole('link', { name: 'Not read · 1' })).toBeVisible();
    await page.getByRole('button', { name: 'Mark as read' }).click();
    await expect(page.getByRole('link', { name: 'Not read · 0' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark as unread' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: 'Changes', exact: true })).toBeVisible();

    // Downloads: one Excel file per page; the download is noted for the owner.
    await page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: 'Downloads' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Downloads' })).toBeVisible();
    if (back !== 1) await page.goto(`/accountant/downloads?when=${month}`);
    await shot('downloads');
    const waiting = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download Payouts' }).click();
    const file = await waiting;
    expect(file.suggestedFilename()).toMatch(/^Payouts-.*\.xlsx$/u);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(readFileSync(await file.path()));
    expect(book.worksheets.map(s => s.name)).toEqual(['Payouts', 'Payouts · Dolfield', 'Payouts · Liberty', 'Payouts · Park']);
    expect(book.worksheets[0]?.getRow(3).values).toContain('Paid to');
    const noted = await inspect.query<{ subject: string }>("SELECT subject FROM bm.accountant_activity WHERE tenant_id = $1 AND action = 'download'", [target.tenantId]);
    expect(noted.rows.map(r => r.subject)).toEqual([`Payouts · ${monthName} ${prev.getUTCFullYear()} · All my locations (3)`]);

    // Sales: each day, the missing day reports marked.
    await page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: 'Sales' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Sales' })).toBeVisible();
    await expect(page.getByText('No POS day report')).toHaveCount(2);
    await shot('sales');

    // The owner's own pages stay closed to him.
    await page.goto('/operations');
    await expect(page).toHaveURL(/\/accountant/u);
  } finally {
    await context.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
