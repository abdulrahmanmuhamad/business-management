import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';
import { applyLocationOperationsPreset, claimLicenseReading, createDatabasePool, settleLicenseReading } from '../../packages/database/dist/index.js';
import { randomUUID } from 'node:crypto';

test('owner reviews a license, keeps renewal instructions and custom reminders, and resumes a renewal draft', async ({ browser }, info) => {
  test.setTimeout(150_000);
  const pool = runtimePool(), tenant = await createHttpTenant(pool, 'LicenseReview'), location = tenant.locations[0];
  const context = await actorContext(browser, tenant.owner, 'UTC'), page = await context.newPage();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/documents?location=${location}`);
    await page.getByRole('link', { name: 'Licenses & permits →' }).click();
    await page.getByRole('button', { name: '+ Add license' }).click();
    await page.getByLabel('License name / type', { exact: true }).fill('Food permit');
    await page.getByLabel('License number', { exact: true }).fill('00042-AB');
    await page.getByLabel('Issuer', { exact: true }).fill('Synthetic licensing office');
    await page.getByLabel('Issue date', { exact: true }).fill('2026-01-01');
    await page.getByLabel('Effective date', { exact: true }).fill('2026-01-02');
    await page.getByLabel('Expiration date', { exact: true }).fill('2030-12-31');
    await page.getByLabel('Renewal method', { exact: true }).selectOption('online');
    await page.getByLabel('Renewal approach', { exact: true }).fill('Open the renewal website, enter permit number, and bring the receipt to the office.');
    await page.getByLabel('Renewal website (https://)', { exact: true }).fill('https://renew.example.invalid/permits');
    await page.getByLabel('Renewal office address', { exact: true }).fill('100 Synthetic Street, Suite 2');
    await page.getByRole('group', { name: 'Reminder 1', exact: true }).getByLabel('Days before expiration').fill('45');
    await page.getByRole('group', { name: 'Reminder 2', exact: true }).getByLabel('Local time').fill('10:30');
    await page.getByLabel('App for LicenseReview owner', { exact: true }).check();
    await page.getByLabel('Email for LicenseReview owner', { exact: true }).check();
    await page.screenshot({ path: info.outputPath('license-review-phone.png'), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.getByRole('button', { name: 'Confirm license & reminders', exact: true }).click();
    await expect(page.getByText('License confirmed and reminder schedule saved.')).toBeVisible();
    const list = await context.request.get(`/api/v1/locations/${location}/licenses`);
    expect(list.status()).toBe(200);
    const saved = (await list.json()).items[0];
    expect(saved.fields).toMatchObject({ number: '00042-AB', renewal_method: 'online', renewal_approach: 'Open the renewal website, enter permit number, and bring the receipt to the office.', renewal_address: '100 Synthetic Street, Suite 2' });
    expect(saved.reminders).toEqual([{ days_before: 45, time: '09:00' }, { days_before: 15, time: '10:30' }, { days_before: 7, time: '09:00' }]);
    expect(saved.recipients).toEqual([{ membership_id: tenant.owner.membershipId, email: true, app: true }]);
    await page.getByRole('button', { name: /Food permit.*00042-AB/u }).click();
    await expect(page.getByRole('heading', { name: 'History', exact: true })).toBeVisible();
    await expect(page.getByText(/Version 1 · confirmed/u)).toBeVisible();
    await expect(page.getByLabel('Renewal approach', { exact: true })).toHaveValue(saved.fields.renewal_approach);
    await page.getByRole('button', { name: 'Upload renewal', exact: true }).click();
    await page.getByLabel('Expiration date', { exact: true }).fill('2031-12-31');
    await page.getByRole('button', { name: 'Save draft', exact: true }).click();
    await expect(page.getByText('Draft saved. Review the details before activating reminders.')).toBeVisible();
    const draft = (await (await context.request.get(`/api/v1/locations/${location}/licenses/${saved.id}`)).json());
    expect(draft.current.fields.expiry_date).toBe('2030-12-31');
    expect(draft.fields.expiry_date).toBe('2031-12-31');
    await page.reload();
    await page.getByRole('button', { name: /Food permit.*00042-AB/u }).click();
    await expect(page.getByLabel('Renewal approach', { exact: true })).toHaveValue(saved.fields.renewal_approach);
    await page.getByRole('button', { name: 'Confirm license & reminders', exact: true }).click();
    await expect(page.getByText('License confirmed and reminder schedule saved.')).toBeVisible();
    const renewed = await (await context.request.get(`/api/v1/locations/${location}/licenses/${saved.id}`)).json();
    expect(renewed.current.fields.expiry_date).toBe('2031-12-31');
    expect(renewed.history[0].action).toBe('renewed');
    expect(renewed.history.some((entry: { fields: { expiry_date: string } }) => entry.fields.expiry_date === '2030-12-31')).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: info.outputPath('license-register-desktop.png'), fullPage: true });
    // Restoring unsent values must retain their original version rather than silently adopting a newer save.
    await page.getByRole('button', { name: /Food permit.*00042-AB/u }).click();
    await page.getByRole('button', { name: 'Edit details & reminders', exact: true }).click();
    await page.getByLabel('Renewal approach', { exact: true }).fill('Local unsent instructions');
    await page.getByRole('button', { name: '‹ Licenses & permits', exact: true }).click();
    const otherSave = await context.request.patch(`/api/v1/locations/${location}/licenses/${saved.id}`, { headers: { origin: 'http://localhost:3100', 'idempotency-key': randomUUID() },
      data: { expected_version: renewed.version, document_id: renewed.document_id, fields: { ...renewed.fields, issuer: 'Changed in another tab' }, reminders: renewed.reminders, recipients: renewed.recipients, confirm: true, renewal: false } });
    expect(otherSave.status()).toBe(200);
    await page.getByRole('button', { name: /Food permit.*00042-AB/u }).click();
    await expect(page.getByLabel('Renewal approach', { exact: true })).toHaveValue('Local unsent instructions');
    await page.getByRole('button', { name: 'Confirm license & reminders', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'This license changed' })).toBeVisible();
    await page.getByRole('button', { name: 'Compare saved version', exact: true }).click();
    await expect(page.getByText('Someone saved changes while you were editing. Your entries have not been overwritten.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Keep my entries', exact: true })).toHaveCount(0);
    expect((await (await context.request.get(`/api/v1/locations/${location}/licenses/${saved.id}`)).json()).fields.issuer).toBe('Changed in another tab');
    await page.getByRole('button', { name: 'Replace my entries with saved version', exact: true }).click();
    await expect(page.getByLabel('Issuer', { exact: true })).toHaveValue('Changed in another tab');
  } finally { await context.close(); await pool.end(); }
});

test('manager upload retains private original; employee and other tenant cannot read license or file', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), worker = createDatabasePool(process.env.TEST_WORKER_DATABASE_URL ?? ''), tenant = await createHttpTenant(pool, 'LicenseFiles'), location = tenant.locations[0];
  const manager = await createTenantActor(pool, tenant, 'manager', [location], 'LicenseManager');
  await applyLocationOperationsPreset(pool, { sessionId: tenant.owner.sessionId, locationId: location, membershipId: manager.membershipId ?? '', kind: 'manager', includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const employee = await createTenantActor(pool, tenant, 'employee', [location], 'LicenseEmployee');
  const foreign = await createHttpTenant(pool, 'ForeignLicense');
  const contexts = await Promise.all([manager, employee, foreign.owner].map(actor => actorContext(browser, actor, 'UTC')));
  try {
    const [context, staff, outsider] = contexts;
    if (!context || !staff || !outsider) throw new Error('Missing browser fixture context');
    const page = await context.newPage();
    await page.goto(`/documents/licenses?location=${location}`);
    await page.getByRole('button', { name: '+ Add license' }).click();
    await page.getByLabel('License name / type', { exact: true }).fill('Fuel permit');
    await page.getByLabel('Renewal approach', { exact: true }).fill('Visit the permit office in person.');
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6WWQAAAAASUVORK5CYII=', 'base64');
    await page.getByLabel('Upload a license', { exact: true }).setInputFiles({ name: 'Fuel permit.png', mimeType: 'image/png', buffer: bytes });
    await expect(page.getByRole('link', { name: 'Download original', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel('Renewal approach', { exact: true })).toHaveValue('Visit the permit office in person.');
    const saved = (await (await context.request.get(`/api/v1/locations/${location}/licenses`)).json()).items[0];
    expect(saved.confirmed).toBe(false);
    expect(saved.fields.renewal_approach).toBe('Visit the permit office in person.');
    // A synthetic reader result exercises the actual background/version/UI path without contacting Haiku.
    await page.getByLabel('Renewal approach', { exact: true }).fill('Visit the permit office with the previous license and receipt.');
    const claimed = await claimLicenseReading(worker);
    expect(claimed.status).toBe('claimed');
    if (claimed.status !== 'claimed' || claimed.license_id !== saved.id) throw new Error('Missing owned license reading fixture');
    expect(await settleLicenseReading(worker, { id: claimed.id, token: claimed.token, reading: { ok: true, problem: null,
      fields: { name: 'Fuel permit', number: '00098-X', issuer: 'Synthetic Department', issue_date: '2026-01-01', effective_date: null,
        expiry_date: '2030-12-31', no_expiration: false, licensed_business: null, address: null, notes: null } } })).toMatchObject({ status: 'read' });
    await expect(page.getByRole('button', { name: 'Apply document reading', exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel('License number', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Renewal approach', { exact: true })).toHaveValue('Visit the permit office with the previous license and receipt.');
    await page.getByRole('button', { name: 'Apply document reading', exact: true }).click();
    await expect(page.getByLabel('License number', { exact: true })).toHaveValue('00098-X');
    await expect(page.getByLabel('Renewal approach', { exact: true })).toHaveValue('Visit the permit office with the previous license and receipt.');
    const source = `/api/v1/locations/${location}/licenses/${saved.id}/documents/${saved.document_id}/content`;
    const downloaded = await context.request.get(source);
    expect(downloaded.status()).toBe(200);
    expect(await downloaded.body()).toEqual(bytes);
    for (const denied of [staff, outsider]) {
      expect((await denied.request.get(`/api/v1/locations/${location}/licenses`)).status()).toBe(404);
      expect((await denied.request.get(`/api/v1/locations/${location}/licenses/${saved.id}`)).status()).toBe(404);
      expect((await denied.request.get(source)).status()).toBe(404);
      expect((await denied.request.get(`/api/v1/documents/items/${saved.document_id}/content`)).status()).toBe(404);
    }
    await page.getByLabel('This license has no expiration', { exact: true }).check();
    await page.getByRole('button', { name: 'Confirm license & reminders', exact: true }).click();
    await expect(page.getByText('License confirmed and reminder schedule saved.')).toBeVisible();
    await page.getByRole('button', { name: /Fuel permit.*00098-X/u }).click();
    await page.getByRole('button', { name: 'Edit details & reminders', exact: true }).click();
    await page.getByLabel('Renewal approach', { exact: true }).fill('Unsent custom renewal instruction');
    await page.getByRole('button', { name: '‹ Licenses & permits', exact: true }).click();
    await page.getByRole('button', { name: /Fuel permit.*00098-X/u }).click();
    await expect(page.getByLabel('Renewal approach', { exact: true })).toHaveValue('Unsent custom renewal instruction');
    await expect(page.getByLabel('Renewal approach', { exact: true })).toBeEnabled();
    await staff.newPage().then(async employeePage => {
      await employeePage.goto(`/documents?location=${location}`);
      await expect(employeePage.getByRole('link', { name: 'Licenses & permits →' })).toHaveCount(0);
    });
    // Manager revocation is enforced by the APIs as soon as the assignment is removed.
    await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive' WHERE tenant_id=$1 AND employee_membership_id=$2", [tenant.tenantId, manager.membershipId]);
    expect((await context.request.get(source)).status()).toBe(404);
  } finally { await Promise.all(contexts.map(context => context.close())); await Promise.all([pool.end(), inspect.end(), worker.end()]); }
});
