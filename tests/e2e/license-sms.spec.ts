import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { confirmLicenseSmsPhone, requestLicenseSmsPhone, saveLicense, type LicenseFields, type LicenseSmsSettings } from '@bm/database';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';

const fields: LicenseFields = { name: 'SMS browser permit', number: 'SMS-BROWSER', issuer: null, issue_date: null, effective_date: null, expiry_date: '2030-12-31', no_expiration: false, licensed_business: null, address: null, notes: null, renewal_approach: null, renewal_method: 'other', renewal_url: null, renewal_address: null };
test('SMS stays off; a fixture-verified recipient can save choices with conflict and unsent-typing protection', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const sameOrigin = { origin: 'http://localhost:3100' };
  const pool = runtimePool(), tenant = await createHttpTenant(pool, 'SmsBrowser'), location = tenant.locations[0], context = await actorContext(browser, tenant.owner, 'UTC'), page = await context.newPage();
  try {
    // Isolated verification fixture: no provider call and no real phone or text.
    const challenge = randomUUID(); await requestLicenseSmsPhone(pool, tenant.owner.sessionId, '+12025550102', challenge, 'a'.repeat(64)); await confirmLicenseSmsPhone(pool, tenant.owner.sessionId, challenge, 'a'.repeat(64));
    const l = await saveLicense(pool, { sessionId: tenant.owner.sessionId, locationId: location, licenseId: null, expectedVersion: null, documentId: null, fields, reminders: [{ days_before: 30, time: '09:00' }], recipients: [], confirm: true, renewal: false, key: randomUUID() });
    await page.setViewportSize({ width: 390, height: 844 }); await page.goto(`/documents/licenses?location=${location}`);
    await expect(page.getByText('SMS reminders are not available yet. Email and app reminders remain available.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send verification code', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: /SMS browser permit.*SMS-BROWSER/u }).click();
    const sms = page.getByRole('region', { name: 'License SMS recipients' }), checkbox = sms.getByLabel('SMS for SmsBrowser owner', { exact: true });
    await checkbox.check(); await expect(sms.getByRole('button', { name: 'Save SMS recipients' })).toBeEnabled();
    await page.getByRole('button', { name: '‹ Licenses & permits', exact: true }).click();
    await page.getByRole('button', { name: /SMS browser permit.*SMS-BROWSER/u }).click(); await expect(checkbox).toBeChecked();
    const path = `/api/v1/locations/${location}/licenses/${l.id}/sms`;
    const settingsResponse = await context.request.get(path, { headers: sameOrigin }); expect(settingsResponse.status()).toBe(200);
    const current: LicenseSmsSettings = await settingsResponse.json();
    const concurrent = await context.request.put(path, { headers: sameOrigin, data: { version: current.version, revision: current.revision, members: [] } }); expect(concurrent.status()).toBe(200);
    await sms.getByRole('button', { name: 'Save SMS recipients' }).click(); await expect(sms.getByRole('alert')).toContainText('The license changed'); await expect(checkbox).toBeChecked();
    await sms.getByRole('button', { name: 'Discard it', exact: true }).click(); await sms.getByRole('button', { name: 'Refresh SMS settings', exact: true }).click();
    await expect(checkbox).not.toBeChecked(); await checkbox.check(); await sms.getByRole('button', { name: 'Save SMS recipients' }).click(); await expect(sms.getByText('SMS recipient choices saved.')).toBeVisible();
    const savedResponse = await context.request.get(path, { headers: sameOrigin }); expect(savedResponse.status()).toBe(200);
    const saved: LicenseSmsSettings = await savedResponse.json();
    expect(saved.recipients.filter(p => p.selected).map(p => p.membership_id)).toEqual([tenant.owner.membershipId]);
    await page.screenshot({ path: info.outputPath('license-sms-phone.png'), fullPage: true }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1000 }); await page.screenshot({ path: info.outputPath('license-sms-desktop.png'), fullPage: true });
  } finally { await context.close(); await pool.end(); }
});

test('simulated phone enrollment keeps consent optional, verifies a code and lets the user stop', async ({ browser }, info) => {
  const pool = runtimePool(), tenant = await createHttpTenant(pool, 'SmsEnrollment'), context = await actorContext(browser, tenant.owner, 'UTC'), page = await context.newPage();
  let requests = 0, confirmed = false;
  const challenge = randomUUID();
  try {
    // Browser UI fixture only. Actual signed-callback/database behavior is checked separately.
    await context.route('**/api/v1/me/license-sms**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/request')) { requests++; expect(route.request().postDataJSON()).toEqual({ phone: '+12025550102', consent: true }); return route.fulfill({ json: { challenge_id: challenge } }); }
      if (url.pathname.endsWith('/confirm')) { expect(route.request().postDataJSON()).toEqual({ challenge_id: challenge, code: '123456' }); confirmed = true; }
      if (route.request().method() === 'PATCH') { expect(route.request().postDataJSON()).toEqual({ action: 'disable' }); confirmed = false; }
      return route.fulfill({ json: { available: true, phone: confirmed ? '+12025550102' : null, verified: confirmed, opted_in: confirmed, challenge_id: null } });
    });
    await page.setViewportSize({ width: 390, height: 844 }); await page.goto(`/documents/licenses?location=${tenant.locations[0]}`);
    const card = page.getByRole('region', { name: 'My SMS reminders', exact: true });
    await card.getByLabel('My US mobile number', { exact: true }).fill('+12025550102'); await card.getByRole('button', { name: 'Send verification code', exact: true }).click(); expect(requests).toBe(0);
    await card.getByRole('checkbox').check(); await card.getByRole('button', { name: 'Send verification code', exact: true }).click();
    await card.getByLabel('Verification code', { exact: true }).fill('123456'); await card.getByRole('button', { name: 'Verify phone & enable SMS', exact: true }).click();
    await expect(card.getByText('Enabled for +12025550102.')).toBeVisible(); await page.screenshot({ path: info.outputPath('sms-consent-phone.png'), fullPage: true });
    await card.getByRole('button', { name: 'Turn off my SMS reminders', exact: true }).click(); await expect(card.getByText('SMS reminders are turned off for your account in this business.')).toBeVisible(); expect(confirmed).toBe(false);
  } finally { await context.close(); await pool.end(); }
});
