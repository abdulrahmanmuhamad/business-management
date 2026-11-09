import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, mutationHeaders, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';
import { monday, moveDate } from '../../apps/web/lib/employee-presentation';
import { validJpegBytes } from '../fixtures/evidence-formats.js';

const form = (page: Page, name: string) => page.locator('form').filter({ has: page.getByRole('heading', { name, exact: true }) });

async function published(pool: ReturnType<typeof runtimePool>, target: HttpTenant, actor: HttpActor) {
  for (const [index, locationId] of target.locations.slice(0, 2).entries()) {
    const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Synthetic FE02 published shifts', idempotencyKey: randomUUID() });
    const now = Math.floor(Date.now() / 1000) * 1000, date = new Date(now).toISOString().slice(0, 10), tomorrow = moveDate(date, 1);
    // Both locations must have shifts in the week this walkthrough opens.
    // On Sunday, use Friday's overnight shift instead of next week's Monday.
    const overnightDate = monday(tomorrow) === monday(date) ? tomorrow : moveDate(date, -2), following = moveDate(overnightDate, 1);
    const start = index === 0 ? new Date(now - 3600_000).toISOString() : `${overnightDate}T22:00:00.000Z`;
    const end = index === 0 ? new Date(now + 3600_000).toISOString() : `${following}T02:00:00.000Z`;
    await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments: [{ employeeLocationId: actor.employeeLocationIds[index] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19), resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations'], overlapApproved: false }], idempotencyKey: randomUUID() });
  }
}

test('Employee must attach a photo to a Safe Drop and Payout; the owner sees it on the record', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'photo-rule'), loc = target.locations[0];
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 2), 'photo-rule-worker');
  await published(pool, target, employee);
  await grantOperations(pool, target, employee, loc, ['view', 'create', 'edit']);
  const owner = await actorContext(browser, target.owner), employeeContext = await actorContext(browser, employee);
  try {
    // Owner switches the rule on in Operational setup.
    const ownerPage = await owner.newPage();
    await ownerPage.goto(`/administration?location=${loc}&view=modules`);
    const ruleCard = ownerPage.locator('form[aria-label^="Photo with entries"]');
    await ruleCard.getByLabel('Require a photo with employee Safe Drops and Payouts').check();
    await ruleCard.getByRole('button', { name: 'Save photo rule' }).click();
    await expect(ruleCard.getByRole('status')).toHaveText('Photos are now required.');

    const page = await employeeContext.newPage();
    await page.goto(`/operations?location=${loc}`);
    const cash = form(page, 'New Safe Drop');
    await expect(cash.getByText('Photo of the drop slip (required)')).toBeVisible();
    await cash.getByLabel('Amount').fill('40.00');
    await cash.getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect(cash.locator('.field-error')).toHaveText('Add a photo of the receipt or drop slip before saving.');

    await cash.getByLabel(/Photo of the drop slip/u).setInputFiles({ name: 'drop-slip.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(validJpegBytes) });
    await expect(cash.getByRole('status').filter({ hasText: 'Photo ready.' })).toBeVisible({ timeout: 60_000 });
    await expect(cash.getByRole('img', { name: 'Preview of drop-slip.jpg' })).toBeVisible();
    const saving = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/v1/locations/${loc}/safe-drops`);
    await cash.getByRole('button', { name: 'Save Safe Drop' }).click();
    const saved = await saving; expect(saved.status()).toBe(201);
    const body = saved.request().postDataJSON() as { evidence_ids: string[] };
    expect(body.evidence_ids).toHaveLength(1);

    // The server refuses an employee entry without a photo even if the screen is bypassed.
    const bypass = await employeeContext.request.post(`/api/v1/locations/${loc}/safe-drops`, { headers: mutationHeaders(), data: {
      occurred_at: new Date().toISOString(), shift_assignment_id: null, category: 'Reg Safe', amount: { currency: 'USD', minor_units: '100' },
      pnc_machine_id: null, notes: '', evidence_ids: [] } });
    expect(bypass.status()).toBeGreaterThanOrEqual(400);

    // Payout: same rule.
    const pay = form(page, 'New Payout');
    await expect(pay.getByText('Photo of the receipt (required)')).toBeVisible();

    // Owner opens the Safe Drop and sees the photo.
    await ownerPage.goto(`/operations?location=${loc}`);
    const row = ownerPage.locator('.record-row').filter({ hasText: 'Reg Safe' }).first();
    await expect(row.getByText('Photo', { exact: true })).toBeVisible();
    await row.click();
    await expect(ownerPage.getByRole('img', { name: 'Photo 1' })).toBeVisible();
  } finally { await owner.close(); await employeeContext.close(); await pool.end(); }
});
