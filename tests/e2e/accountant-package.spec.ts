import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { expect, test, type APIRequestContext } from '@playwright/test';
import type ExcelJSModule from 'exceljs';
import { createPayout, inviteAccountant, redeemEnrollmentInvitation, saveVendor } from '@bm/database';
import { validJpegBytes, validPdfBytes } from '../fixtures/evidence-formats.js';
import { actorContext, createHttpTenant, inspectionPool, runtimePool, type HttpActor } from './bm013-http-helpers';

const ExcelJS = createRequire(resolve('apps/web/package.json'))('exceljs') as typeof ExcelJSModule;

/** The files in a .zip and their bytes, read with Python's zipfile (which also checks every checksum). */
function unzip(bytes: Buffer): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'bm-acct-zip-')), path = join(dir, 'package.zip');
  writeFileSync(path, bytes);
  const out = execFileSync('python3', ['-I', '-c', [
    'import sys,json,zipfile,hashlib', 'z=zipfile.ZipFile(sys.argv[1])', 'assert z.testzip() is None',
    'print(json.dumps({n: hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist()}))'].join('\n'), path]).toString();
  return JSON.parse(out) as Record<string, string>;
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Uploads a photo the way the payout and delivery forms do and waits until it is checked. */
async function upload(request: APIRequestContext, inspect: ReturnType<typeof inspectionPool>, locationId: string, filename: string, mediaType: string, bytes: Uint8Array): Promise<string> {
  const headers = { origin: 'http://localhost:3100', 'idempotency-key': randomUUID() };
  const intake = await request.post(`/api/v1/locations/${locationId}/entry-photos`, { headers: { ...headers, 'content-type': 'application/json' },
    data: { filename, media_type: mediaType, byte_size: bytes.byteLength, sha256: sha(bytes), purpose: 'entry_attachment' } });
  expect(intake.status()).toBe(200);
  const slot = await intake.json() as { id: string };
  const content = await request.put(`/api/v1/evidence/${slot.id}/content`, { headers: { ...headers, 'idempotency-key': randomUUID(), 'content-type': 'application/octet-stream' },
    data: Buffer.from(bytes) });
  expect([200, 202]).toContain(content.status());
  await expect.poll(async () => (await inspect.query<{ status: string }>('SELECT status FROM bm.evidence_objects WHERE id = $1', [slot.id])).rows[0]?.status,
    { timeout: 60_000 }).toBe('clean');
  return slot.id;
}

// Owner, 21 Nov 2026: the month package (.zip) on Downloads and "Download with receipts" on Payouts (canvas "Exports", "Payouts").
test('The accountant downloads the month package with every Excel file and the receipts in folders by location and date', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Acct package');
  const [liberty, park, dolfield] = target.locations, owner = target.owner;
  // Last month on the stations' New York clock (the first hours of a UTC month are still the previous month there).
  const now = new Date(`${new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })}T12:00:00Z`), prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const month = prev.toISOString().slice(0, 7), monthName = prev.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long' });
  const day = (n: number) => `${month}-${String(n).padStart(2, '0')}`;
  await inspect.query("UPDATE bm.locations SET name = CASE id WHEN $2 THEN 'Liberty' WHEN $3 THEN 'Park' ELSE 'Dolfield' END, location_type = 'gas_station', timezone = 'America/New_York' WHERE tenant_id = $1",
    [target.tenantId, liberty, park]);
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

  // The owner photographs two receipts for a Liberty payout and an invoice for a Dolfield fuel delivery.
  const ownerContext = await actorContext(browser, owner as HttpActor);
  const receipt = await upload(ownerContext.request, inspect, liberty ?? '', 'IMG_0412.JPG', 'image/jpeg', validJpegBytes);
  const invoice = await upload(ownerContext.request, inspect, liberty ?? '', 'invoice.pdf', 'application/pdf', validPdfBytes);
  const fuelPhoto = await upload(ownerContext.request, inspect, dolfield ?? '', 'delivery.jpg', 'image/jpeg', validJpegBytes);
  await ownerContext.close();
  const maintenance = (await saveVendor(pool, { sessionId: owner.sessionId, vendorId: null, name: 'Maintenance', locationIds: [...target.locations], joinExisting: false, key: randomUUID() })).vendor;
  const pay = (loc: string, n: number, cents: number, more: object) => createPayout(pool, { sessionId: owner.sessionId, locationId: loc, occurredAt: `${day(n)}T12:00:00-04:00`,
    shiftAssignmentId: null, method: 'Cash', purpose: 'Vendor', amount: { currency: 'USD', minorUnits: String(cents) }, idempotencyKey: randomUUID(), ...more });
  await pay(liberty ?? '', 22, 142000, { method: 'Check', checkNumber: '1184', vendor: { kind: 'permanent', vendorId: maintenance.id }, invoiceNumber: 'INV-20817', evidenceIds: [receipt, invoice] });
  await pay(park ?? '', 20, 9600, { vendor: { kind: 'other', otherName: 'Ice Express' }, invoiceNumber: '4471' });
  const record = randomUUID();
  await inspect.query(`INSERT INTO bm.fuel_ledger_deliveries (tenant_id,id,location_id,business_date,product,gross,net,created_by,updated_by,record_id)
    VALUES ($1,$2,$3,$4,'regular',6010,6000,$5,$5,$6)`, [target.tenantId, randomUUID(), dolfield, day(9), owner.userId, record]);
  await inspect.query("UPDATE bm.fuel_delivery_invoices SET cost_state='saved', supplier='Howard Energy', invoice_number='271309', total_cents=1452300 WHERE tenant_id=$1 AND record_id=$2",
    [target.tenantId, record]);
  await inspect.query('INSERT INTO bm.fuel_ledger_delivery_photos (tenant_id,location_id,record_id,evidence_id,added_by) VALUES ($1,$2,$3,$4,$5)',
    [target.tenantId, dolfield, record, fuelPhoto, owner.userId]);

  // The accountant: the whole LLC, receipts on, no employee pay.
  const email = `acct-package-${randomUUID()}@example.invalid`;
  const invited = await inviteAccountant(pool, { sessionId: owner.sessionId, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [target.legalEntityId], locations: [], areas: ['sales', 'fuel', 'payouts', 'receipts', 'cash', 'lottery_ebt'], show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true, name = 'Adam Accountant' WHERE email = $1 RETURNING id", [email]);
  const accountantId = user.rows[0]?.id ?? '';
  const sessionId = randomUUID(), sessionToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [sessionId, accountantId, sessionToken]);
  await redeemEnrollmentInvitation(pool, sessionId, invited.secret, randomUUID());
  const accountant: HttpActor = { userId: accountantId, sessionId, sessionToken, employeeLocationIds: [] };

  const context = await actorContext(browser, accountant), page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 980 });
  const shot = async (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  try {
    // Downloads: one package with every file he may see and every photo.
    await page.goto('/accountant/downloads');
    await expect(page.getByRole('heading', { level: 2, name: `Month package · ${monthName} ${prev.getUTCFullYear()}` })).toBeVisible();
    await expect(page.getByText('Every file below in one download, plus all receipt and invoice photos in folders by location and date.')).toBeVisible();
    await shot('downloads');
    const waiting = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download package (.zip)' }).click();
    const file = await waiting;
    expect(file.suggestedFilename()).toMatch(/^Month-package-.*\.zip$/u);
    const bytes = readFileSync(await file.path());
    const files = unzip(bytes);
    const photos = 'Receipts and invoices';
    // Two photos of one payout saved at the same moment may come in either order.
    expect(Object.keys(files).sort()).toEqual(['Summary.xlsx', 'Daily sales.xlsx', 'Fuel.xlsx', 'Payouts.xlsx', 'Paid per vendor.xlsx', 'Cash and bank.xlsx', 'Lottery and EBT.xlsx',
      `${photos}/Dolfield/${day(9)}/Fuel delivery - Howard Energy - invoice 271309 - $14,523.00.jpg`,
      `${photos}/Liberty/${day(22)}/Vendor payout - Maintenance - $1,420.00 - invoice INV-20817 - check 1184.jpg`,
      `${photos}/Liberty/${day(22)}/Vendor payout - Maintenance - $1,420.00 - invoice INV-20817 - check 1184.pdf`,
      'Read me.txt'].sort());
    expect(files[`${photos}/Liberty/${day(22)}/Vendor payout - Maintenance - $1,420.00 - invoice INV-20817 - check 1184.pdf`]).toBe(sha(validPdfBytes));
    expect(files[`${photos}/Dolfield/${day(9)}/Fuel delivery - Howard Energy - invoice 271309 - $14,523.00.jpg`]).toBe(sha(validJpegBytes));

    // The Excel files inside open, one sheet per location as picked.
    const dir = mkdtempSync(join(tmpdir(), 'bm-acct-x-')), zipPath = join(dir, 'p.zip');
    writeFileSync(zipPath, bytes);
    const payoutsXlsx = execFileSync('python3', ['-I', '-c', 'import sys,zipfile;sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read("Payouts.xlsx"))', zipPath]);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(payoutsXlsx);
    expect(book.worksheets.map(s => s.name)).toEqual(['Payouts', 'Payouts · Liberty', 'Payouts · Park']);

    // Payouts: Download Excel and Download with receipts (payout receipts only).
    await page.getByRole('navigation', { name: 'Accountant menu' }).getByRole('link', { name: 'Payouts' }).click();
    await expect(page.getByRole('link', { name: 'Download Excel' })).toBeVisible();
    // A PDF invoice shows as a "PDF · tap to open" tile, not a broken picture.
    const tile = await page.request.get(`/api/v1/accountant/photos/${invoice}?thumb=1`);
    expect(tile.headers()['content-type']).toBe('image/svg+xml');
    await expect.poll(() => page.getByRole('img', { name: 'Receipt photo 2 · tap to zoom' }).evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
    await shot('payouts');
    const waiting2 = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download with receipts' }).click();
    const withReceipts = await waiting2;
    expect(withReceipts.suggestedFilename()).toMatch(/^Payouts-with-receipts-.*\.zip$/u);
    expect(Object.keys(unzip(readFileSync(await withReceipts.path()))).sort()).toEqual(['Payouts.xlsx',
      `${photos}/Liberty/${day(22)}/Vendor payout - Maintenance - $1,420.00 - invoice INV-20817 - check 1184.jpg`,
      `${photos}/Liberty/${day(22)}/Vendor payout - Maintenance - $1,420.00 - invoice INV-20817 - check 1184.pdf`, 'Read me.txt'].sort());

    // Both downloads are noted for the owner.
    const noted = await inspect.query<{ subject: string }>("SELECT subject FROM bm.accountant_activity WHERE tenant_id = $1 AND action = 'download' ORDER BY recorded_at", [target.tenantId]);
    expect(noted.rows.map(r => r.subject)).toEqual([`Month package · ${monthName} ${prev.getUTCFullYear()} · All my locations (3)`,
      `Payouts with receipts · ${monthName} ${prev.getUTCFullYear()} · All my locations (3)`]);

    // Without the Receipts switch: no photos and no "Download with receipts".
    await inspect.query("UPDATE bm.accountant_access SET areas = array_remove(areas, 'receipts') WHERE tenant_id = $1", [target.tenantId]);
    await page.reload();
    await expect(page.getByRole('link', { name: 'Download with receipts' })).toHaveCount(0);
    const readHeaders = { origin: 'http://localhost:3100', 'sec-fetch-site': 'same-origin' };
    const res = await page.request.get(`/api/v1/accountant/package?where=all&when=${month}`, { headers: readHeaders });
    expect(res.status()).toBe(200);
    const plain = unzip(Buffer.from(await res.body()));
    expect(Object.keys(plain).some(n => n.startsWith(photos))).toBe(false);
    expect((await page.request.get(`/api/v1/accountant/package?where=all&when=${month}&only=payouts`, { headers: readHeaders })).status()).toBe(200);
  } finally {
    await context.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
