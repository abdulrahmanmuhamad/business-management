import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  addTenantMembership, assignLocation, createOwnTimeLog, createScheduleVersion, inviteAccountant, provisionIdentity, publishScheduleVersion,
  redeemEnrollmentInvitation, setPayRate, setPaySchedule
} from '@bm/database';
import { actorContext, createHttpTenant, inspectionPool, runtimePool, type HttpActor } from './bm013-http-helpers';
import { clockedWhole } from '../support/own-clock';

// Audit UX-04 / UX-05 (22 Nov 2026): no page may scroll sideways. Long station and LLC names made the accountant's
// Where select wider than a phone; the owner's Pay table pushed the page 40px at tablet width.
const minute = 60_000, hour = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/u, 'Z');
const longStation = 'Sunny Crown Gas & Convenience #299 Liberty Heights Road';

async function sideways(page: Page) {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out = [...document.querySelectorAll<HTMLElement>('a, button, select, input')]
      .filter(e => e.offsetParent !== null && !e.closest('.acct-table-card, .acct-section, .pnc-table-wrap, [data-scroll]'))
      .filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.right > width + 1 || r.left < -1); })
      .map(e => `${e.tagName.toLowerCase()} "${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 40)}"`);
    return { extra: document.documentElement.scrollWidth - width, out };
  });
}

test('Accountant pages fit 320 and 390px phones; the owner Pay page fits a 768px tablet', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Widths');
  const [liberty] = target.locations, owner = target.owner;
  await inspect.query("UPDATE bm.locations SET name = CASE id WHEN $2 THEN $3 ELSE name END WHERE tenant_id = $1", [target.tenantId, liberty, longStation]);
  await inspect.query("UPDATE bm.legal_entities SET name = 'Sunny Crown Petroleum Holdings of Maryland LLC' WHERE tenant_id = $1", [target.tenantId]);

  // One person with pay at the long-named station, so the owner's Pay table has a row.
  const workerUser = await provisionIdentity(pool, { email: `widths-worker-${randomUUID()}@example.invalid`, name: 'Mohammed Abdulrahman Al-Saleh', emailVerified: true });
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

  // An accountant with every area.
  const email = `widths-acct-${randomUUID()}@example.invalid`;
  const invited = await inviteAccountant(pool, { sessionId: owner.sessionId, email, expiresInHours: 24, idempotencyKey: randomUUID(),
    scope: { legal_entities: [target.legalEntityId], locations: [], areas: ['sales', 'fuel', 'payouts', 'receipts', 'pay', 'cash', 'lottery_ebt'], show_pay_rates: true, ends_on: null } });
  const user = await pool.query<{ id: string }>("UPDATE bm_auth.users SET email_verified = true, name = 'Adam Accountant' WHERE email = $1 RETURNING id", [email]);
  const accountantId = user.rows[0]?.id ?? '';
  const sessionId = randomUUID(), sessionToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
  await pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id)
    VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','email_otp',statement_timestamp(),NULL)`, [sessionId, accountantId, sessionToken]);
  await redeemEnrollmentInvitation(pool, sessionId, invited.secret, randomUUID());
  const accountant: HttpActor = { userId: accountantId, sessionId, sessionToken, employeeLocationIds: [] };

  const acct = await actorContext(browser, accountant), page = await acct.newPage();
  const ownerContext = await actorContext(browser, owner), ownerPage = await ownerContext.newPage();
  const problems: string[] = [];
  try {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of ['sales', 'fuel', 'payouts', 'pay', 'cash', 'lottery', 'downloads', 'changes', '']) {
        await page.goto(`/accountant/${path}?where=loc:${liberty}`);
        await expect(page.locator('main, .acct-main').first()).toBeVisible();
        await page.waitForLoadState('networkidle');
        const r = await sideways(page);
        if (width === 320 && ['sales', 'downloads'].includes(path)) await page.screenshot({ path: info.outputPath(`accountant-${path}-320.png`), fullPage: true });
        if (r.extra > 1 || r.out.length > 0) problems.push(`${width}px /accountant/${path}: page +${r.extra}px; outside: ${r.out.join(', ')}`);
      }
    }
    for (const width of [768, 1024]) {
      await ownerPage.setViewportSize({ width, height: 900 });
      await ownerPage.goto('/pay');
      await ownerPage.getByRole('combobox', { name: 'Period' }).selectOption({ label: 'Current pay period' });
      await expect(ownerPage.getByRole('rowheader', { name: /^Mohammed Abdulrahman Al-Saleh at /u })).toBeVisible({ timeout: 20_000 });
      const r = await sideways(ownerPage);
      await ownerPage.screenshot({ path: info.outputPath(`owner-pay-${width}.png`), fullPage: true });
      if (r.extra > 1 || r.out.length > 0) problems.push(`${width}px /pay: page +${r.extra}px; outside: ${r.out.join(', ')}`);
    }
    expect(problems).toEqual([]);
  } finally {
    await Promise.all([acct.close(), ownerContext.close()]);
    await Promise.all([pool.end(), inspect.end()]);
  }
});
