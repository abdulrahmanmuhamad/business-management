import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type ExcelJSModule from 'exceljs';
import {
  addTenantMembership, assignLocation, createOwnTimeLog, createSafeDrop, createScheduleVersion, inviteAccountant, provisionIdentity, publishScheduleVersion, readTeamPay,
  recordPay, redeemEnrollmentInvitation, setPayRate, setPaySchedule
} from '@bm/database';
import { actorContext, createCleanEvidence, createHttpTenant, inspectionPool, runtimePool, type HttpActor } from './bm013-http-helpers';
import { clockedWhole } from '../support/own-clock';

const ExcelJS = createRequire(resolve('apps/web/package.json'))('exceljs') as typeof ExcelJSModule;
const minute = 60_000, hour = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, 'Z');
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 24 * hour).toISOString().slice(0, 10);

// Owner, 20 Nov 2026: the accountant's Employee pay, Cash & bank and Lottery & EBT pages (migration 171).
test('The accountant reads employee pay with rates, cash and bank with another LLC hidden, and lottery and EBT, and downloads Excel', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Acct more');
  const [liberty, park, dolfield] = target.locations, owner = target.owner;
  const otherLlc = randomUUID();
  await inspect.query("INSERT INTO bm.legal_entities (tenant_id,id,name) VALUES ($1,$2,'Other LLC')", [target.tenantId, otherLlc]);
  await inspect.query(`UPDATE bm.locations SET name = CASE id WHEN $2 THEN 'Liberty' WHEN $3 THEN 'Park' ELSE 'Dolfield' END, location_type = 'gas_station', timezone = 'UTC',
      legal_entity_id = CASE id WHEN $4 THEN $5 ELSE legal_entity_id END WHERE tenant_id = $1`, [target.tenantId, liberty, park, dolfield, otherLlc]);

  // Postgres 18 (CI) runs a deferred check as the role that queued it; Postgres 16 (local) runs it at COMMIT as bm_app.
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

  // Ahmed Saleh worked 8 hours at Liberty 30 hours ago at $15.00 an hour and was paid $50.00 of it in cash.
  const workerUser = await provisionIdentity(pool, { email: `acct-more-worker-${randomUUID()}@example.invalid`, name: 'Ahmed Saleh', emailVerified: true });
  const membership = await addTenantMembership(pool, { tenantId: target.tenantId, actorUserId: owner.userId, subjectUserId: workerUser, role: 'employee', idempotencyKey: randomUUID() });
  await inspect.query("UPDATE bm.tenant_memberships SET activated_at='2020-01-01T00:00:00Z' WHERE tenant_id=$1 AND id=$2", [target.tenantId, membership]);
  const worker = await assignLocation(pool, { tenantId: target.tenantId, actorUserId: owner.userId, membershipId: membership, locationId: liberty, role: 'employee', activeFrom: '2020-01-01', idempotencyKey: randomUUID() });
  const workerSession = randomUUID();
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [workerSession, workerUser, randomUUID().replaceAll('-', ''), target.tenantId]);
  const start = Math.floor(Date.now() / minute) * minute - 30 * hour, day = iso(start).slice(0, 10);
  const draft = await createScheduleVersion(pool, { sessionId: owner.sessionId, locationId: liberty, label: 'Synthetic', idempotencyKey: randomUUID() });
  await publishScheduleVersion(pool, { sessionId: owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, idempotencyKey: randomUUID(),
    assignments: [{ employeeLocationId: worker, localDate: day, localStartAt: iso(start).slice(0, 19), localEndAt: iso(start + 8 * hour).slice(0, 19),
      resolvedStartAt: iso(start), resolvedEndAt: iso(start + 8 * hour), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }] });
  const shift = (await inspect.query<{ id: string }>('SELECT id FROM bm.shift_assignments WHERE employee_location_assignment_id=$1', [worker])).rows[0]?.id ?? '';
  await clockedWhole(inspect, shift);
  await createOwnTimeLog(pool, { sessionId: workerSession, employeeLocationId: worker, shiftAssignmentId: shift, startsAt: iso(start), endsAt: iso(start + 8 * hour), breaks: [], idempotencyKey: randomUUID() });
  await setPayRate(pool, { sessionId: owner.sessionId, employeeLocationId: worker, hourlyRate: '15', effectiveFrom: '2026-01-01' });
  await setPaySchedule(pool, { sessionId: owner.sessionId, employeeLocationIds: [worker], frequency: 'monthly', payWeekday: null, anchor: null });
  const row = (await readTeamPay(pool, { sessionId: owner.sessionId, locationId: null, mode: 'current', from: day, through: day })).rows.find(r => r.employee_location_id === worker);
  const photo = await createCleanEvidence(inspect, target, liberty, 'payroll');
  await recordPay(pool, { sessionId: owner.sessionId, employeeLocationId: worker, from: row?.period_start ?? day, through: row?.period_end ?? day, amountMinor: '5000',
    method: 'Cash', checkNumber: null, evidenceIds: [photo], advanceId: null, advanceMinor: null, key: randomUUID() });

  // Cash: drops, weekend money into PNC, $2,000 to Dolfield (another LLC), $500 from the owner, a till $12.40 short.
  for (const [category, cents] of [['PNC Safe', 40000], ['Liquid Cash', 2500]] as const) {
    await createSafeDrop(pool, { sessionId: owner.sessionId, locationId: liberty, occurredAt: new Date(Date.now() - 60_000).toISOString(), category,
      pncMachineId: null, amount: { currency: 'USD', minorUnits: String(cents) }, idempotencyKey: randomUUID() });
  }
  const move = (kind: string, fromLoc: string | null, fromType: string, toLoc: string | null, toType: string | null, cents: number, note: string | null, pnc: string | null) =>
    inspect.query(`INSERT INTO bm.cash_movements (tenant_id,id,kind,from_location,from_type,to_location,to_type,cents,occurred_at,occurred_on,pnc_date,note,from_before,to_before,created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,($9::date + time '12:00') AT TIME ZONE 'UTC',$9,$10,$11,500000,0,$12)`,
      [target.tenantId, randomUUID(), kind, fromLoc, fromType, toLoc, toType, cents, day, pnc, note, owner.userId]);
  await move('convert', liberty, 'weekend', liberty, 'pnc', 30000, null, day);
  await move('transfer', liberty, 'ones', dolfield, 'weekend', 200000, 'Change for the weekend', null);
  await move('transfer', null, 'owner', liberty, 'ones', 50000, null, null);
  await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,shift_position,shift_label,register_no,submitted_by,submitted_membership,read_state,read_values,review)
    VALUES ($1,$2,'till',$3,1,'Morning',1,$4,$5,'read',$6,'saved')`, [target.tenantId, liberty, day, owner.userId, owner.membershipId,
    JSON.stringify({ sales: 0, tax: 0, total_sales: 0, fuel_sales: 0, merch_sales: 0, short_over: -1240 })]);

  // Lottery: Lotto $490.00 against $500.00 on the register, a $5 pack that sold 10 tickets, $25.00 EBT.
  await inspect.query(`INSERT INTO bm.lottery_days (tenant_id,id,location_id,business_date,lotto_register,lotto_actual,scratch_register,payout_register,payout_actual,created_by,updated_by)
    VALUES ($1,$2,$3,$4,50000,49000,5200,12000,12000,$5,$5)`, [target.tenantId, randomUUID(), liberty, day, owner.userId]);
  const cell = randomUUID(), pack = randomUUID();
  await inspect.query('INSERT INTO bm.lottery_cells (tenant_id,id,location_id,cell_number,added_on,created_by) VALUES ($1,$2,$3,1,$4,$5)', [target.tenantId, cell, liberty, day, owner.userId]);
  await inspect.query(`INSERT INTO bm.lottery_packs (tenant_id,id,location_id,cell_id,game_name,ticket_cents,opening_number,direction,started_on,created_by,updated_by)
    VALUES ($1,$2,$3,$4,'Lucky 7s',500,50,'down',$5,$6,$6)`, [target.tenantId, pack, liberty, cell, day, owner.userId]);
  await inspect.query('INSERT INTO bm.lottery_closings (tenant_id,location_id,pack_id,business_date,closing_number,entered_by,updated_by) VALUES ($1,$2,$3,$4,40,$5,$5)',
    [target.tenantId, liberty, pack, day, owner.userId]);
  await inspect.query(`INSERT INTO bm.ebt_entries (tenant_id,id,location_id,business_date,position,shift_label,amount_cents,created_by,updated_by)
    VALUES ($1,$2,$3,$4,1,'Morning',2500,$5,$5)`, [target.tenantId, randomUUID(), liberty, day, owner.userId]);

  // The accountant: the first LLC only, with pay rates shown.
  const email = `acct-more-${randomUUID()}@example.invalid`;
  const invited = await inviteAccountant(pool, { sessionId: owner.sessionId, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [target.legalEntityId], locations: [], areas: ['pay', 'cash', 'lottery_ebt'], show_pay_rates: true, ends_on: null } });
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
  const dates = `when=custom&from=${addDays(day, -5)}&through=${addDays(day, 3)}`;
  const menu = page.getByRole('navigation', { name: 'Accountant menu' });
  try {
    // Employee pay: hours, rate (allowed), earned and paid; the payment with its pay period.
    await page.goto(`/accountant/pay?where=all&${dates}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Employee pay' })).toBeVisible();
    await expect(menu.getByText('Soon')).toHaveCount(0);
    const person = page.getByRole('row', { name: /^Ahmed Saleh/u }).first();
    await expect(person.getByRole('cell')).toHaveText(['Liberty', '8.00', '—', '$15.00', '$120.00', '$50.00', '$70.00']);
    for (const label of ['Amount due', 'Paid', 'Remaining']) await expect(page.locator('.acct-tile__label', { hasText: new RegExp(`^${label}$`, 'u') })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Payments' }).getByRole('row', { name: /Ahmed Saleh/u })).toContainText(/Pay .* – .*Cash\$50\.00/u);
    await shot('pay');

    // Cash & bank: the transfer to Dolfield shows as "Another location"; Dolfield is never named.
    await menu.getByRole('link', { name: 'Cash & bank' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Cash & bank' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Safe drops' }).getByRole('row', { name: /PNC safe \(to the bank\)/u })).toContainText('$400.00');
    const moved = page.getByRole('region', { name: 'Money moved' });
    await expect(moved.getByRole('row', { name: /Another location/u })).toContainText('−$2,000.00');
    await expect(moved.getByRole('row', { name: /Transfer Owner Liberty/u })).toContainText('+$500.00');
    await expect(moved.getByRole('columnheader', { name: 'Notes' })).toBeVisible();
    await expect(page.locator('.acct-tile__label', { hasText: 'Remaining (not deposited)' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Tills short or over' })).toContainText('−$12.40');
    await expect(page.getByText('Dolfield')).toHaveCount(0);
    await shot('cash');

    // Lottery & EBT: over / short = actual − register; scratch-offs per game.
    await menu.getByRole('link', { name: 'Lottery & EBT' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Lottery & EBT' })).toBeVisible();
    const lotteryDay = page.getByRole('region', { name: 'Each day' }).getByRole('row').filter({ hasText: '$490.00' }).first();
    await expect(lotteryDay).toContainText('−$10.00');
    await expect(lotteryDay).toContainText('$25.00');
    await expect(page.getByRole('region', { name: 'Scratch-offs sold by game' }).getByRole('row', { name: /Lucky 7s/u })).toContainText('$50.00');
    await shot('lottery');

    // Downloads: the three new files are ready; Lottery & EBT downloads as Excel.
    await menu.getByRole('link', { name: 'Downloads' }).click();
    for (const name of ['Employee pay', 'Cash & bank', 'Lottery & EBT']) await expect(page.getByRole('link', { name: `Download ${name}` })).toBeVisible();
    await shot('downloads');
    const waiting = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download Lottery & EBT' }).click();
    const file = await waiting;
    expect(file.suggestedFilename()).toMatch(/^Lottery-and-EBT-.*\.xlsx$/u);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(readFileSync(await file.path()));
    expect(book.worksheets.map(s => s.name)).toEqual(['Lottery & EBT', 'Scratch-offs']);

    // A switched-off area stays closed.
    await page.goto('/accountant/payouts');
    await expect(page).toHaveURL(/\/accountant$/u);
  } finally {
    await context.close();
    await Promise.all([pool.end(), inspect.end()]);
  }
});
