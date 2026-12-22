import { expect, test, type Page } from '@playwright/test';
import { createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// Review H1 (21 Dec 2026, migration 279): a money or access change after an email-code sign-in asks for the passkey,
// then the same save goes through; without a passkey nothing is saved and the page says what to do.
async function otp(page: Page, email: string) {
  await page.goto('/sign-in'); await page.getByLabel('Email address').fill(email); await page.getByRole('button', { name: 'Send one-time code' }).click();
  await expect(page.getByText('A one-time code was sent')).toBeVisible({ timeout: 20_000 });
  const response = await page.request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` } });
  expect(response.status()).toBe(200); const captured = await response.json() as { otp: string };
  await page.getByLabel('One-time code').fill(captured.otp); await page.getByRole('button', { name: 'Verify and sign in' }).click(); await expect(page).not.toHaveURL(/sign-in$/u);
}
async function addBank(page: Page, location: string, bank: string) {
  await page.goto(`/settings?location=${location}`);
  const card = page.locator('#bank-accounts');
  await card.getByLabel('Bank name').fill(bank); await card.getByLabel('Account number').fill('123456789');
  await card.getByRole('button', { name: 'Save bank account' }).click();
  return card;
}

test('A bank account saved after an email-code sign-in asks for the passkey, then saves', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'stepup-passkey');
  const context = await browser.newContext(), page = await context.newPage();
  const email = (await inspect.query<{ email: string }>('SELECT email FROM bm_auth.users WHERE id=$1', [target.owner.userId])).rows[0]?.email;
  if (!email) throw Error('Missing synthetic owner email');
  const cdp = await context.newCDPSession(page); await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  try {
    await otp(page, email);
    await page.goto('/account/security'); await page.getByRole('button', { name: 'Register a passkey' }).click(); await expect(page.getByText('Passkey registered.')).toBeVisible();
    const refused = page.waitForResponse((response) => response.url().endsWith('/api/v1/cash/banks') && response.request().method() === 'POST');
    const card = await addBank(page, target.locations[0] as string, 'Synthetic Step-up Bank');
    const first = await refused;
    expect(first.status()).toBe(403); expect(await first.json()).toMatchObject({ code: 'PASSKEY_REQUIRED' });
    // The page asked the passkey (the virtual authenticator answers) and sent the same save again.
    await expect(card.getByText('Synthetic Step-up Bank')).toBeVisible();
    const saved = await inspect.query<{ n: number }>('SELECT count(*)::int AS n FROM bm.bank_accounts WHERE tenant_id=$1 AND bank_name=$2', [target.tenantId, 'Synthetic Step-up Bank']);
    expect(saved.rows[0]?.n).toBe(1);
    const sessions = await inspect.query<{ auth_method: string }>(`SELECT auth_method FROM bm_auth.sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [target.owner.userId]);
    expect(sessions.rows[0]?.auth_method).toBe('passkey');
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});

test('Without a passkey the bank account is not saved and the page says how to add one', async ({ browser }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'stepup-nopasskey');
  const context = await browser.newContext(), page = await context.newPage();
  const email = (await inspect.query<{ email: string }>('SELECT email FROM bm_auth.users WHERE id=$1', [target.owner.userId])).rows[0]?.email;
  if (!email) throw Error('Missing synthetic owner email');
  // An authenticator with no passkey for this account: the browser's passkey request fails.
  const cdp = await context.newCDPSession(page); await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  try {
    await otp(page, email);
    const card = await addBank(page, target.locations[0] as string, 'Synthetic Unsaved Bank');
    await expect(card.getByText(/This change needs your passkey/u)).toBeVisible({ timeout: 30_000 });
    const saved = await inspect.query<{ n: number }>('SELECT count(*)::int AS n FROM bm.bank_accounts WHERE tenant_id=$1 AND bank_name=$2', [target.tenantId, 'Synthetic Unsaved Bank']);
    expect(saved.rows[0]?.n).toBe(0);
  } finally { await context.close(); await pool.end(); await inspect.end(); }
});
