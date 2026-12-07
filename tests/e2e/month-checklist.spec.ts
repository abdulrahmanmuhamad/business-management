import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// FX-11 (UX-09): on Reports -> Months, an open month lists what is still missing at each location, with a link to fix
// it, before it closes. Same rule the close applies; fits a phone.
const monthOf = (offset: number) => { const d = new Date(`${new Date().toISOString().slice(0, 7)}-01T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + offset); return d.toISOString().slice(0, 10); };

test('an open month shows what is missing before it closes, with where to fix it', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Checklist');
  const [station = '', , unused = ''] = target.locations;
  const month = monthOf(0), today = Number(new Date().toISOString().slice(8, 10));
  try {
    const membership = (await inspect.query<{ id: string }>('SELECT id FROM bm.tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [target.tenantId, target.owner.userId])).rows[0]?.id;
    const day = (n: number) => `${month.slice(0, 8)}${String(n).padStart(2, '0')}`;
    // Last month the station sent a report (so POS is in use); this month day 1 was sent but not checked yet.
    for (const [date, review] of [[monthOf(-1), 'saved'], [day(1), 'open']] as const) {
      await inspect.query(`INSERT INTO bm.pos_docs (tenant_id,location_id,kind,business_date,submitted_by,submitted_membership,read_state,read_values,review)
        VALUES ($1,$2,'day',$3,$4,$5,'read',$6,$7)`, [target.tenantId, station, date, target.owner.userId, membership,
        JSON.stringify({ total_sales: 1500, fuel_sales: 1000, merch_sales: 400, taxes: 100, discounts: 0, payment_out: 0, grades: [] }), review]);
    }
    const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/reports?view=months');
    const panel = page.getByRole('region', { name: /^Before .* closes$/u });
    await expect(panel).toBeVisible();
    const place = panel.getByRole('listitem').filter({ hasText: 'Checklist location A' }).first();
    // Day 1 is due once the 1st has passed in the location's business day; until then it is "not due yet".
    if (today >= 2) {
      await expect(place).toContainText('POS day report sent but not checked for');
      await expect(place).toContainText('to fix');
    }
    if (today >= 3) await expect(place).toContainText('POS day report not sent for');
    // A location that never sends POS reports is not shown as missing.
    if (unused !== '') await expect(panel.getByRole('listitem').filter({ hasText: 'Checklist location C' }).first()).toContainText('not in use at this location yet');
    // The link goes to the right location and day.
    if (today >= 2) await expect(place.getByRole('link', { name: 'Check the first one' })).toHaveAttribute('href', `/pos?location=${station}&date=${day(1)}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await context.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
