import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { createPayout, inviteAccountant, redeemEnrollmentInvitation, saveVendor } from '@bm/database';
import { actorContext, createHttpTenant, inspectionPool, runtimePool, type HttpActor } from './bm013-http-helpers';

/**
 * A stand-in for Intuit on 127.0.0.1:3199 (the app points there only in tests): sign-in, tokens, the company's
 * accounts and its journal entries.
 */
function fakeIntuit() {
  const entries = new Map<string, { sync: number; body: Record<string, unknown> }>();
  const calls: string[] = [];
  let next = 500;
  const accounts = ['Undeposited Funds', 'Sales:Merchandise', 'Sales:Fuel', 'Sales tax payable', 'Repairs and maintenance', 'Repairs', 'Checking', 'Cash on hand']
    .map((n, i) => ({ Id: String(i + 1), Name: n.split(':').pop(), FullyQualifiedName: n, AccountType: 'Expense', Active: true }))
    .concat([{ Id: '99', Name: 'Accounts Payable (A/P)', FullyQualifiedName: 'Accounts Payable (A/P)', AccountType: 'Accounts Payable', Active: true }]);
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1:3199');
    let raw = '';
    req.on('data', c => { raw += String(c); });
    req.on('end', () => {
      const json = (v: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      calls.push(`${req.method} ${url.pathname}${url.searchParams.get('operation') ? '?delete' : ''}`);
      if (url.pathname === '/connect/oauth2') {
        const back = new URL(url.searchParams.get('redirect_uri') ?? '');
        back.search = new URLSearchParams({ code: 'test-code-123', state: url.searchParams.get('state') ?? '', realmId: '9130350' }).toString();
        res.writeHead(302, { location: back.toString() }); res.end(); return;
      }
      if (url.pathname === '/oauth2/v1/tokens/bearer') {
        const auth = Buffer.from((req.headers.authorization ?? '').replace('Basic ', ''), 'base64').toString();
        if (auth !== 'ABtestclient123:test-secret-456') { json({ error: 'invalid_client' }, 401); return; }
        json({ access_token: `access-${randomUUID()}`, refresh_token: 'refresh-1', expires_in: 3600, x_refresh_token_expires_in: 8_640_000 }); return;
      }
      if (url.pathname === '/v2/oauth2/tokens/revoke') { json({}); return; }
      const path = url.pathname.replace('/v3/company/9130350/', '');
      if (path === 'companyinfo/9130350') { json({ CompanyInfo: { CompanyName: 'Liberty Fuel LLC' } }); return; }
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      if (path === 'query') {
        const q = url.searchParams.get('query') ?? '';
        if (q.includes('JournalEntry')) {
          const doc = /DocNumber = '([^']+)'/u.exec(q)?.[1], hit = [...entries].find(([, e]) => e.body.DocNumber === doc);
          json({ QueryResponse: hit ? { JournalEntry: [{ Id: hit[0], SyncToken: String(hit[1].sync) }] } : {} }); return;
        }
        json({ QueryResponse: { Account: accounts } }); return;
      }
      if (path.startsWith('journalentry/')) {
        const e = entries.get(path.split('/')[1] ?? '');
        if (e) json({ JournalEntry: { Id: path.split('/')[1], SyncToken: String(e.sync) } }); else json({ Fault: { Error: [{ Message: 'Object Not Found', code: '610' }] } }, 400);
        return;
      }
      if (path === 'journalentry' && url.searchParams.get('operation') === 'delete') { entries.delete(String(body.Id)); json({ JournalEntry: { Id: body.Id } }); return; }
      if (path === 'journalentry' && body.Id) { const e = entries.get(String(body.Id)); if (e) { e.sync += 1; e.body = body; } json({ JournalEntry: { Id: body.Id, SyncToken: String(e?.sync ?? 0) } }); return; }
      if (path === 'journalentry') { const id = String(next++); entries.set(id, { sync: 0, body }); json({ JournalEntry: { Id: id, SyncToken: '0' } }); return; }
      json({}, 404);
    });
  });
  return { server, entries, calls };
}

// Owner, 21 Nov 2026: QuickBooks Online, one company per location (canvas boards "Owner · Settings → QuickBooks",
// "Accountant · QuickBooks · connected" and "… files").
test('The owner saves the Intuit keys; the accountant connects a company and matches his accounts; sending waits for the owner to approve the company, then books the closed month', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const intuit = fakeIntuit();
  await new Promise<void>(resolve => intuit.server.listen(3199, '127.0.0.1', resolve));
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Acct QuickBooks');
  const [liberty, park] = target.locations, owner = target.owner;
  const now = new Date(), m2 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));
  const month = m2.toISOString().slice(0, 10), monthLabel = m2.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const day = (n: number) => `${month.slice(0, 7)}-${String(n).padStart(2, '0')}`;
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
  for (const [loc, n] of [[liberty, 3], [liberty, 4], [park, 3]] as const) {
    await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
      VALUES ($1,$2,'day',$3,$4,$5,'read',$6,'saved')`, [target.tenantId, loc, day(n), owner.userId, owner.membershipId,
      JSON.stringify({ merch_sales: 180000, fuel_sales: 420000, taxes: 10800, total_sales: 610800, discounts: 0, payment_out: 0, grades: [] })]);
  }
  const maintenance = (await saveVendor(pool, { sessionId: owner.sessionId, vendorId: null, name: 'Maintenance', locationIds: [...target.locations], joinExisting: false, key: randomUUID() })).vendor;
  await createPayout(pool, { sessionId: owner.sessionId, locationId: liberty ?? '', occurredAt: `${day(10)}T12:00:00-04:00`, shiftAssignmentId: null, method: 'Check', checkNumber: '1184',
    purpose: 'Vendor', amount: { currency: 'USD', minorUnits: '142000' }, vendor: { kind: 'permanent', vendorId: maintenance.id }, invoiceNumber: 'INV-20817', idempotencyKey: randomUUID() });

  const email = `acct-qb-${randomUUID()}@example.invalid`;
  const invited = await inviteAccountant(pool, { sessionId: owner.sessionId, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [target.legalEntityId], locations: [], areas: ['sales', 'fuel', 'payouts', 'receipts'], show_pay_rates: false, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true, name = 'Adam Accountant' WHERE email = $1 RETURNING id", [email]);
  const accountantId = user.rows[0]?.id ?? '';
  const sessionId = randomUUID(), sessionToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [sessionId, accountantId, sessionToken]);
  await redeemEnrollmentInvitation(pool, sessionId, invited.secret, randomUUID());
  const accountant: HttpActor = { userId: accountantId, sessionId, sessionToken, employeeLocationIds: [] };

  const ownerContext = await actorContext(browser, owner as HttpActor), ownerPage = await ownerContext.newPage();
  const context = await actorContext(browser, accountant), page = await context.newPage();
  await ownerPage.setViewportSize({ width: 1280, height: 1100 }); await page.setViewportSize({ width: 1280, height: 1100 });
  const shot = async (p: typeof page, name: string) => p.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true });
  try {
    // Before the owner sets it up: files only.
    await page.goto(`/accountant/quickbooks?month=${month}`);
    await expect(page.getByRole('heading', { level: 1, name: 'QuickBooks' })).toBeVisible();
    await expect(page.getByRole('note').filter({ hasText: 'The owner has not set up QuickBooks yet' })).toBeVisible();
    // Migration 176: sending is on (change-only files stay paused), so there is no "paused" note.
    await expect(page.getByRole('note').filter({ hasText: 'paused for now' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Connect QuickBooks' })).toHaveCount(0);

    // The owner: Settings → QuickBooks, the addresses for Intuit, test keys.
    await ownerPage.goto('/settings/quickbooks');
    await expect(ownerPage.getByRole('heading', { level: 1, name: 'QuickBooks' })).toBeVisible();
    await expect(ownerPage.getByText('http://localhost:3100/api/v1/quickbooks/callback')).toBeVisible();
    await expect(ownerPage.getByText('http://localhost:3100/legal/privacy')).toBeVisible();
    await ownerPage.getByLabel('Client ID').fill('ABtestclient123');
    await ownerPage.getByLabel('Client Secret').fill('test-secret-456');
    await ownerPage.getByRole('button', { name: 'Save keys' }).click();
    await expect(ownerPage.getByRole('status')).toHaveText('Keys saved.');
    await expect(ownerPage.getByText(/Saved · test companies · by Owner/u)).toBeVisible();
    const stored = await inspect.query<{ s: string }>('SELECT client_secret_enc s FROM bm.qb_apps WHERE tenant_id = $1', [target.tenantId]);
    expect(stored.rows[0]?.s).toMatch(/^v1\./u);
    expect(stored.rows[0]?.s).not.toContain('test-secret-456');
    await shot(ownerPage, 'owner-settings');

    // The accountant connects Liberty through Intuit's sign-in.
    await page.goto(`/accountant/quickbooks?month=${month}`);
    await expect(page.getByRole('note').filter({ hasText: 'Test companies only' })).toBeVisible();
    await page.getByRole('region', { name: '1 · Your QuickBooks companies' }).locator('.acct-qb-row', { hasText: 'Liberty' }).getByRole('link', { name: 'Connect QuickBooks' }).click();
    await expect(page.getByRole('status')).toHaveText('Connected Liberty to QuickBooks.');
    await expect(page.getByText('Connected to "Liberty Fuel LLC"')).toBeVisible();
    await page.goto(`/accountant/quickbooks?month=${month}&location=${liberty}`);

    // Matching: the lists come from that company; Accounts Payable cannot be picked.
    const pick = async (label: string, account: string) => page.getByRole('combobox', { name: `${label} account` }).selectOption({ label: account });
    await expect(page.getByRole('combobox', { name: 'Money taken in (card, cash and EBT) account' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Accounts Payable (A/P)' }).first()).toBeDisabled();
    await pick('Money taken in (card, cash and EBT)', 'Undeposited Funds');
    await pick('Inside sales', 'Sales:Merchandise');
    await pick('Gas sales (stations that buy and sell)', 'Sales:Fuel');
    await pick('Sales tax collected', 'Sales tax payable');
    await pick('Vendor payouts (vendors without their own account)', 'Repairs');
    await pick('Payouts paid by check', 'Checking');
    await pick('Maintenance', 'Repairs and maintenance');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status')).toHaveText('Saved for Liberty.');
    await shot(page, 'accountant-connected');

    // The owner has not approved the company yet: no send button, and the server refuses a send.
    const sending = page.getByRole('region', { name: `3 · Sending ${monthLabel}` });
    await expect(sending.locator('.acct-qb-row', { hasText: 'Liberty' }).getByText(/Waiting for the owner to approve this QuickBooks company/u)).toBeVisible();
    await expect(sending.getByRole('button', { name: 'Send to QuickBooks' })).toHaveCount(0);
    await expect(sending.locator('.acct-qb-row', { hasText: 'Liberty' }).getByRole('link', { name: 'File (.csv)' })).toBeVisible();
    await inspect.query('INSERT INTO bm.month_close_settings (tenant_id, starts_with) VALUES ($1, $2) ON CONFLICT (tenant_id) DO UPDATE SET starts_with = EXCLUDED.starts_with', [target.tenantId, month]);
    const refused = await page.request.post('/api/v1/accountant/quickbooks/send', { data: { location_id: liberty, month, kind: 'month' },
      headers: { origin: 'http://localhost:3100' } });
    expect(refused.status()).toBe(409);
    expect((await refused.json() as { message?: string }).message).toContain('approved');
    expect(intuit.entries.size).toBe(0);
    expect(intuit.calls.some(c => c.includes('journalentry'))).toBe(false);

    // The owner looks at the company the accountant connected and approves it; then the accountant sends the closed month.
    await ownerPage.reload();
    await expect(ownerPage.getByText(/Not approved yet: nothing is sent/u)).toBeVisible();
    await ownerPage.getByRole('button', { name: 'Approve this company' }).click();
    await expect(ownerPage.getByRole('status')).toHaveText('Liberty: company approved.');
    await expect(ownerPage.getByText(/Approved: nothing but "Liberty Fuel LLC"/u)).toBeVisible();
    await page.goto(`/accountant/quickbooks?month=${month}&location=${liberty}`);
    await sending.locator('.acct-qb-row', { hasText: 'Liberty' }).getByRole('button', { name: 'Send to QuickBooks' }).click();
    await expect(page.getByRole('status')).toContainText(/Liberty: \d+ added, 0 updated, 0 removed/u);
    expect(intuit.entries.size).toBeGreaterThan(0);
    const booked = intuit.entries.size;
    // Sending again changes nothing.
    await page.goto(`/accountant/quickbooks?month=${month}&location=${liberty}`);
    await expect(sending.locator('.acct-qb-row', { hasText: 'Liberty' }).getByRole('button', { name: 'Send to QuickBooks' })).toHaveCount(0);
    expect(intuit.entries.size).toBe(booked);

    // Park is not connected: he types his account names and downloads the file.
    await page.getByRole('combobox', { name: 'Location' }).selectOption({ label: 'Park' });
    await expect(page.getByRole('heading', { name: '2 · Match our lines to your accounts · Park' })).toBeVisible();
    for (const [label, name] of [['Money taken in (card, cash and EBT)', 'Undeposited Funds'], ['Inside sales', 'Sales:Merchandise'],
      ['Gas sales (stations that buy and sell)', 'Sales:Fuel'], ['Sales tax collected', 'Sales tax payable']] as const) {
      await page.getByLabel(`${label} account`, { exact: true }).fill(name);
    }
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status')).toHaveText('Saved for Park.');
    await shot(page, 'accountant-files');
    const waiting = page.waitForEvent('download');
    await sending.locator('.acct-qb-row', { hasText: 'Park' }).getByRole('link', { name: 'Journal entries (.csv)' }).click();
    const file = await waiting;
    expect(file.suggestedFilename()).toMatch(/^QuickBooks-Park-.*\.csv$/u);
    const csv = readFileSync(await file.path(), 'utf8').replace(/^﻿/u, '').split('\r\n');
    expect(csv[0]).toBe('Journal No,Journal Date,Account Name,Debits,Credits,Description,Memo');
    expect(csv[1]).toBe(`PARK-S${day(3).replaceAll('-', '')},${day(3).slice(5, 7)}/03/${day(3).slice(0, 4)},Undeposited Funds,6108.00,,Sales ${day(3)},Business Management · Park · Sales ${day(3)}`);

    // The owner sees the connection and every send in the activity list; then disconnects Liberty.
    const activity = await inspect.query<{ subject: string }>("SELECT subject FROM bm.accountant_activity WHERE tenant_id = $1 AND action IN ('send','download') ORDER BY recorded_at", [target.tenantId]);
    expect(activity.rows.map(r => r.subject)).toEqual(['Connected QuickBooks · Liberty · Liberty Fuel LLC', 'Owner approved QuickBooks company · Liberty · Liberty Fuel LLC',
      `Sent to QuickBooks · ${monthLabel} · Liberty`, `QuickBooks file · ${monthLabel} · Park`]);
    await ownerPage.reload();
    await expect(ownerPage.getByText(/Connected to "Liberty Fuel LLC" · last sent/u)).toBeVisible();
    await ownerPage.getByRole('button', { name: 'Disconnect' }).click();
    await ownerPage.getByRole('button', { name: 'Disconnect' }).click();
    await expect(ownerPage.getByRole('status')).toHaveText('Liberty disconnected.');
    expect(intuit.calls).toContain('POST /v2/oauth2/tokens/revoke');
    const left = await inspect.query("SELECT status, access_enc, refresh_enc FROM bm.qb_connections WHERE tenant_id = $1", [target.tenantId]);
    expect(left.rows).toEqual([{ status: 'disconnected', access_enc: null, refresh_enc: null }]);

    // The public pages Intuit asks for open without signing in.
    const anonymous = await browser.newContext(), visitor = await anonymous.newPage();
    for (const [path, heading] of [['/legal/privacy', 'Privacy policy'], ['/legal/terms', 'Terms of use'], ['/quickbooks/disconnected', 'QuickBooks is disconnected']] as const) {
      await visitor.goto(path);
      await expect(visitor.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    }
    await anonymous.close();
  } finally {
    await Promise.all([context.close(), ownerContext.close()]);
    await new Promise<void>(resolve => intuit.server.close(() => resolve()));
    await Promise.all([pool.end(), inspect.end()]);
  }
});
