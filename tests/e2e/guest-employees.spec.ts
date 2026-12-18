import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, inspectionPool, runtimePool } from './bm013-http-helpers';
import { applyLocationOperationsPreset } from '../../packages/database/dist/index.js';
import { randomUUID } from 'node:crypto';

// Owner, 15 Nov 2026: guest employees. A manager adds a guest on the phone, the guest signs up with the invite link
// (email code, own name), works as an employee of that location, shows on the schedule, and access ends.
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test('Guests: add on the phone, guest signs up, schedule shows the Guest tag, access ends', async ({ browser, request }, info) => {
  test.setTimeout(180_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Guests'), location = target.locations[0] ?? '';
  await inspect.query("UPDATE bm.locations SET timezone='UTC' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  const manager = await createTenantActor(pool, target, 'manager', [location], 'Guest manager');
  await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: manager.membershipId ?? '', kind: 'manager',
    includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  const email = `guest-${randomUUID()}@example.invalid`;
  try {
    const managerContext = await actorContext(browser, manager, 'UTC'), page = await managerContext.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/guests?location=${location}`);
    await expect(page.getByRole('heading', { name: 'Guests', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: '+ Add a guest' }).click();
    const form = page.getByRole('form', { name: 'Add a guest' });
    await form.getByLabel('First name').fill('Ali');
    await form.getByLabel('Last name').fill('Hassan');
    await form.getByLabel('Email (for the invite)').fill(email);
    // A period of four days; the third is off.
    const days = form.getByRole('group', { name: 'Days they work' }).getByRole('button');
    await expect(days).toHaveCount(4);
    await days.nth(2).click();
    await expect(days.nth(2)).toHaveAttribute('aria-pressed', 'false');
    await form.getByRole('button', { name: 'Whole day' }).click();
    await form.getByLabel('Hourly rate ($)').fill('15');
    await expect(form.getByRole('region', { name: 'Check and send' })).toContainText('$15.00 / hour · 72 h planned');
    expect(await noSideScroll(page)).toBe(true);
    await page.screenshot({ path: info.outputPath('add-guest-phone.png'), fullPage: true });
    await form.getByRole('button', { name: 'Add guest and get invite link' }).click();
    const link = await page.getByLabel('Invite link').inputValue();
    expect(link).toContain('/enroll#token=');
    await page.screenshot({ path: info.outputPath('invite-link.png'), fullPage: true });
    await page.getByRole('button', { name: 'Back to guests' }).click();
    await expect(page.getByRole('region', { name: 'Guest list' })).toContainText('not signed up yet');

    // The guest signs up.
    const guestContext = await browser.newContext({ timezoneId: 'UTC' }), guest = await guestContext.newPage();
    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.goto(link.replace(/^https?:\/\/[^/]+/u, ''));
    await expect(guest.getByRole('note')).toContainText('Guest access');
    await guest.getByLabel('Invited email address').fill(email);
    await guest.getByRole('button', { name: 'Send one-time code' }).click();
    await expect(guest.getByText('if this invitation and email are eligible')).toBeVisible();
    const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` } });
    expect(captured.status()).toBe(200);
    await guest.getByLabel('One-time code').fill((await captured.json() as { otp: string }).otp);
    await guest.getByRole('button', { name: 'Verify and accept invitation' }).click();
    await expect(guest.getByText('Enrollment completed.')).toBeVisible();
    await expect(guest.getByLabel('First name')).toHaveValue('Ali');
    await guest.getByLabel('Last name').fill('Hassan-Saleh');
    await guest.getByRole('button', { name: 'Save my name' }).click();
    await expect(guest.getByText('Name saved.')).toBeVisible();
    await expect(guest.getByRole('button', { name: 'Create passkey' })).toBeVisible();
    await guest.screenshot({ path: info.outputPath('guest-sign-up.png'), fullPage: true });
    await guest.getByRole('link', { name: 'Continue' }).click();
    await expect(guest.getByRole('region', { name: 'Guest access' })).toContainText('Today you work all day.');
    await guest.screenshot({ path: info.outputPath('guest-home.png'), fullPage: true });

    // The schedule shows the guest's days with the Guest tag; the list shows the name the guest entered.
    // Owner, 18 Dec 2026: for managers the guests are listed on the schedule's Coverage tab.
    await page.goto(`/schedule?location=${location}&tab=coverage`);
    const card = page.getByRole('region', { name: 'Coverage', exact: true });
    await expect(card).toContainText('Ali Hassan-Saleh');
    await expect(card.getByText('Guest', { exact: true })).toHaveCount(3);
    await page.goto(`/guests?location=${location}`);
    await page.getByRole('button', { name: 'Ali Hassan-Saleh, guest' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Ali Hassan-Saleh');
    await page.screenshot({ path: info.outputPath('guest-detail.png'), fullPage: true });
    await page.getByRole('button', { name: 'End access now' }).click();
    await page.getByRole('button', { name: 'Yes, end access now' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await page.goto(`/guests?location=${location}`);
    await page.getByRole('button', { name: /Ended/u }).click();
    await expect(page.getByRole('region', { name: 'Guest list' })).toContainText('hours and pay kept');

    // Signed out: the guest's next page asks them to sign in.
    await guest.goto('/');
    await expect(guest).toHaveURL(/sign-in/u);
    await Promise.all([managerContext.close(), guestContext.close()]);
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
