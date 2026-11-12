import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, grantOperations, mutationHeaders, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';
import { monday, moveDate } from '../../apps/web/lib/employee-presentation';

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
  test.setTimeout(240_000);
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
    const ruleCard = ownerPage.locator('form[aria-label^="Entry rules"]');
    await ruleCard.getByLabel('Require a photo with employee Safe Drops and Payouts').check();
    await ruleCard.getByRole('button', { name: 'Save entry rules' }).click();
    await expect(ruleCard.getByRole('status')).toHaveText('Entry rules saved.');

    const page = await employeeContext.newPage();
    await page.goto(`/operations?location=${loc}`);
    const cash = form(page, 'New Safe Drop');
    await expect(cash.getByText('Photo of the drop slip (required)')).toBeVisible();
    await cash.getByLabel('Amount').fill('40.00');
    await cash.getByRole('button', { name: 'Save Safe Drop' }).click();
    await expect(cash.locator('.field-error')).toHaveText('Add a photo of the receipt or drop slip before saving.');

    // A photo like a phone camera makes: 27 megapixels with extra camera data after the end of the JPEG.
    // The server refuses that file as it is, so the page must redraw it before uploading.
    const big = Buffer.from(await page.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 6000; canvas.height = 4500;
      const context = canvas.getContext('2d');
      if (context === null) throw new Error('No canvas');
      context.fillStyle = '#f4f1ea'; context.fillRect(0, 0, 6000, 4500);
      context.fillStyle = '#222'; context.font = '200px sans-serif'; context.fillText('DROP SLIP $125.00', 400, 1200);
      const blob = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.8); });
      if (blob === null) throw new Error('No JPEG');
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    }));
    const phonePhoto = Buffer.concat([big, Buffer.from('SEFH'), Buffer.alloc(4096, 7)]);
    const intake = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === `/api/v1/locations/${loc}/entry-photos`);
    const started = Date.now();
    await cash.getByLabel('Photo of the drop slip: choose photo or file').setInputFiles({ name: 'drop-slip.jpg', mimeType: 'image/jpeg', buffer: phonePhoto });
    const declared = (await intake).postDataJSON() as { media_type: string; byte_size: number };
    expect(declared.media_type).toBe('image/jpeg');
    expect(declared.byte_size).toBeLessThan(phonePhoto.byteLength);
    await expect(cash.getByRole('status').filter({ hasText: 'Photo ready.' })).toBeVisible({ timeout: 60_000 });
    console.log(`Photo ready ${Date.now() - started} ms after choosing a ${(phonePhoto.byteLength / 1048576).toFixed(1)} MB camera photo`);
    await expect(cash.getByRole('img', { name: 'Preview of drop-slip.jpg' })).toBeVisible();
    const saving = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/v1/locations/${loc}/safe-drops`);
    await cash.getByRole('button', { name: 'Save Safe Drop' }).click();
    const saved = await saving; expect(saved.status()).toBe(201);
    const body = saved.request().postDataJSON() as { evidence_ids: string[] };
    expect(body.evidence_ids).toHaveLength(1);

    // Tapping Save straight after taking the photo saves once the upload has finished: no second tap.
    await cash.getByLabel('Amount').fill('7.50');
    const quick = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/v1/locations/${loc}/safe-drops`, { timeout: 60_000 });
    await cash.getByLabel('Photo of the drop slip: take photo').setInputFiles({ name: 'image.jpg', mimeType: 'image/jpeg', buffer: big });
    await cash.getByRole('button', { name: 'Save Safe Drop' }).click();
    const quickSaved = await quick; expect(quickSaved.status()).toBe(201);
    expect((quickSaved.request().postDataJSON() as { evidence_ids: string[] }).evidence_ids).toHaveLength(1);

    // The server refuses an employee entry without a photo even if the screen is bypassed.
    const bypass = await employeeContext.request.post(`/api/v1/locations/${loc}/safe-drops`, { headers: mutationHeaders(), data: {
      occurred_at: new Date().toISOString(), shift_assignment_id: null, category: 'Reg Safe', amount: { currency: 'USD', minor_units: '100' },
      pnc_machine_id: null, notes: '', evidence_ids: [] } });
    expect(bypass.status()).toBeGreaterThanOrEqual(400);

    // Payout: same rule.
    const pay = form(page, 'New Payout');
    await expect(pay.getByText('Photo of the receipt (required)')).toBeVisible();
    // Both ways in: the camera, or a photo or file already on the phone.
    await expect(pay.getByText('Take photo', { exact: true })).toBeVisible();
    await expect(pay.getByText('Choose photo or file', { exact: true })).toBeVisible();
    await expect(pay.getByLabel('Photo of the receipt: take photo')).toHaveAttribute('capture', 'environment');
    await expect(pay.getByLabel('Photo of the receipt: choose photo or file')).not.toHaveAttribute('capture', /.*/u);

    // The employee who took it sees the photo on their own Safe Drop (no report-file permission needed).
    await page.goto(`/operations?location=${loc}`);
    await page.locator('.employee-record-open').filter({ hasText: 'Weekend Safe Drop' }).first().click();
    await expect(page.getByRole('region', { name: 'Transaction detail' }).getByRole('img', { name: 'Photo 1' })).toBeVisible();
    await expect(page.getByText(/report-file access/u)).toHaveCount(0);

    // A manager with ordinary Operations access sees it too.
    const manager = await createTenantActor(pool, target, 'manager', target.locations.slice(0, 1), 'entry-photo-manager');
    await grantOperations(pool, target, manager, loc, ['view']);
    const managerContext = await actorContext(browser, manager), managerPage = await managerContext.newPage();
    try {
      await managerPage.goto(`/operations?location=${loc}`);
      await managerPage.locator('.record-row').filter({ hasText: 'Weekend Safe Drop' }).first().click();
      await expect(managerPage.getByRole('img', { name: 'Photo 1' })).toBeVisible();
    } finally { await managerContext.close(); }

    // Owner opens the Safe Drop and sees the photo.
    await ownerPage.goto(`/operations?location=${loc}`);
    const row = ownerPage.locator('.record-row').filter({ hasText: 'Weekend Safe Drop' }).first();
    await expect(row.getByText('Photo', { exact: true })).toBeVisible();
    await row.click();
    await expect(ownerPage.getByRole('img', { name: 'Photo 1' })).toBeVisible();
  } finally { await owner.close(); await employeeContext.close(); await pool.end(); }
});
