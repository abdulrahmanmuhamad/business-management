import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { CustomerSetupRecovery } from '@bm/database';
import { actorContext, inspectionPool, type HttpActor } from './bm013-http-helpers';

// Root's isolated test-e2e child enables the HTTP gate for ONLY these two IDs.
// The fixture seeds verified accounts/passkey-labelled sessions; it does not
// exercise a real passkey, OTP email, identity ceremony, provider or customer pilot.
const OPERATOR = 'b7600000-0000-4000-8000-000000000001';
const OWNER = 'b7600000-0000-4000-8000-000000000002';
const OUTSIDER = 'b7600000-0000-4000-8000-000000000003';
const ownerEmail = 'synthetic-onboarding-owner@example.invalid';

test('Controlled customer setup recovers a committed lost reply and finishes owner-reviewed provisioning', async ({ browser, baseURL }, info) => {
  test.setTimeout(180_000);
  const target = new URL(process.env.TEST_MIGRATION_DATABASE_URL ?? 'invalid:');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) || !target.pathname.endsWith('_test')) throw new Error('Onboarding fixture requires a disposable loopback test database.');
  if (!baseURL || !['localhost', '127.0.0.1'].includes(new URL(baseURL).hostname)) throw new Error('Onboarding fixture requires a loopback application.');
  const origin = new URL(baseURL).origin, inspect = inspectionPool();
  const prior = await inspect.query<{ enabled: boolean }>('SELECT enabled FROM bm.customer_onboarding_recovery_control WHERE singleton');
  const oldUsers = await inspect.query<{ user_id: string; enabled: boolean }>('SELECT user_id,enabled FROM bm.customer_onboarding_recovery_users WHERE user_id=ANY($1::uuid[])', [[OPERATOR, OWNER]]);
  const actors: HttpActor[] = [];
  const suffix = randomUUID(), business = `Synthetic onboarding ${suffix}`, location = `Synthetic station ${suffix}`;
  const contexts: Awaited<ReturnType<typeof actorContext>>[] = [];
  try {
    for (const [id, email, name] of [[OPERATOR, 'synthetic-onboarding-operator@example.invalid', 'Synthetic onboarding operator'], [OWNER, ownerEmail, 'Synthetic onboarding owner'], [OUTSIDER, 'synthetic-onboarding-outsider@example.invalid', 'Synthetic onboarding outsider']] as const) {
      await inspect.query("INSERT INTO bm_auth.users(id,name,email,email_verified,status) VALUES($1,$2,$3,true,'active') ON CONFLICT(id) DO NOTHING", [id, name, email]);
      const recorded = await inspect.query<{ email: string; name: string; email_verified: boolean; status: string }>('SELECT email,name,email_verified,status FROM bm_auth.users WHERE id=$1', [id]);
      expect(recorded.rows[0]).toEqual({ email, name, email_verified: true, status: 'active' });
      const sessionId = randomUUID(), sessionToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
      await inspect.query("INSERT INTO bm_auth.sessions(id,user_id,token,expires_at,auth_method,authenticated_at) VALUES($1,$2,$3,clock_timestamp()+interval '4 hours','passkey',clock_timestamp())", [sessionId, id, sessionToken]);
      actors.push({ userId: id, sessionId, sessionToken, employeeLocationIds: [] });
    }
    await inspect.query('INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING', [OPERATOR]);
    await inspect.query('UPDATE bm.customer_onboarding_recovery_control SET enabled=true WHERE singleton');
    await inspect.query('INSERT INTO bm.customer_onboarding_recovery_users(user_id,enabled) VALUES($1,true),($2,true) ON CONFLICT(user_id) DO UPDATE SET enabled=EXCLUDED.enabled', [OPERATOR, OWNER]);
    expect((await inspect.query('SELECT enabled FROM bm.customer_onboarding_recovery_users WHERE user_id=$1', [OUTSIDER])).rows).toEqual([]);
    for (const actor of actors) contexts.push(await actorContext(browser, actor));
    const [operatorContext, ownerContext, outsiderContext] = contexts;
    if (!operatorContext || !ownerContext || !outsiderContext) throw new Error('Synthetic browser actors missing.');
    const [operatorActor, ownerActor, outsiderActor] = actors;
    if (!operatorActor || !ownerActor || !outsiderActor) throw new Error('Synthetic sessions missing.');
    const operator = await operatorContext.newPage(), owner = await ownerContext.newPage();
    const hidden = await outsiderContext.request.get('/customer-setup');
    expect(hidden.status()).toBe(404);
    const refusedList = await outsiderContext.request.get('/api/v1/platform/customer-onboarding', { headers: { origin, 'x-bm-expected-session': outsiderActor.sessionId } });
    expect(refusedList.status()).toBe(404);
    expect(await refusedList.text()).not.toContain(business);

    await operator.goto('/customer-setup');
    await expect(operator.getByRole('heading', { name: 'Set up a customer', exact: true })).toBeVisible();
    await expect(operator.getByRole('heading', { name: '1. Recent setup requests', exact: true })).toBeVisible();
    await operator.getByLabel('Intended owner email', { exact: true }).fill(ownerEmail);
    await operator.getByLabel('Business name', { exact: true }).fill(business);
    await operator.getByLabel('Legal entity name', { exact: true }).fill(`${business} LLC`);
    await operator.getByLabel('First location name', { exact: true }).fill(location);
    const locationType = operator.getByRole('combobox', { name: 'Location type', exact: true });
    await info.attach('location-type-selector', { contentType: 'application/json', body: JSON.stringify({
      exact_label_matches: await operator.getByLabel('Location type', { exact: true }).count(),
      exact_combobox_matches: await locationType.count()
    }) });
    await locationType.selectOption({ label: 'Gas station' });
    await expect(locationType).toHaveValue('gas_station');
    await operator.getByLabel('Location time zone', { exact: true }).fill('America/New_York');
    await operator.getByLabel('Business day starts at', { exact: true }).fill('06:30');
    await operator.getByLabel('PNC report window starts at', { exact: true }).fill('21:30');
    let captured: CustomerSetupRecovery | null = null, body: unknown, lost = false, interceptionFinished = false;
    await operator.route('**/api/v1/platform/customer-onboarding', async (route) => {
      if (route.request().method() !== 'POST' || lost) { await route.continue(); return; }
      lost = true; body = route.request().postDataJSON();
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      captured = await response.json() as CustomerSetupRecovery;
      // A genuine application/database commit precedes the deliberate lost ack.
      await route.abort('failed');
      interceptionFinished = true;
    });
    await operator.getByRole('button', { name: 'Save or recover setup request', exact: true }).click();
    await expect(operator.getByRole('heading', { name: 'Keep this original request', exact: true })).toBeVisible();
    await expect.poll(() => captured?.setup.id).toMatch(/^[0-9a-f-]{36}$/u);
    await expect.poll(() => interceptionFinished).toBe(true);
    await expect(operator.getByRole('button', { name: 'Retry original setup request', exact: true })).toBeEnabled();
    const receipt = captured as CustomerSetupRecovery | null;
    if (!receipt) throw new Error('Committed synthetic setup receipt missing.');
    await expect.poll(async () => (await inspect.query<{ n: number }>("SELECT count(*)::int n FROM bm.customer_setups WHERE operator_user_id=$1 AND intent->>'business_name'=$2", [OPERATOR, business])).rows[0]?.n).toBe(1);
    await operator.unroute('**/api/v1/platform/customer-onboarding');
    await operator.reload();
    const row = operator.locator('.record-row').filter({ hasText: business });
    await expect(row).toHaveCount(1);
    await row.getByRole('button', { name: 'Review saved request', exact: true }).click();
    await expect(operator.getByText(receipt.setup.id, { exact: true })).toBeVisible();
    await expect(operator.getByText('06:30:00 · America/New_York local time', { exact: true })).toBeVisible();
    const wrongSession = await operatorContext.request.post('/api/v1/platform/customer-onboarding', { headers: { origin, 'idempotency-key': `wrong-session-${randomUUID()}`, 'x-bm-expected-session': ownerActor.sessionId }, data: body });
    expect(wrongSession.status()).toBe(409);
    expect((await wrongSession.json() as { code: string }).code).toBe('SESSION_CHANGED');
    const sameIntentNewKey = await operatorContext.request.post('/api/v1/platform/customer-onboarding', { headers: { origin, 'idempotency-key': `fresh-recovery-${randomUUID()}`, 'x-bm-expected-session': operatorActor.sessionId }, data: body });
    expect(sameIntentNewKey.status()).toBe(200);
    expect((await sameIntentNewKey.json() as CustomerSetupRecovery).setup.id).toBe(receipt.setup.id);
    expect((await inspect.query<{ n: number }>("SELECT count(*)::int n FROM bm.customer_setups WHERE operator_user_id=$1 AND intent->>'business_name'=$2", [OPERATOR, business])).rows[0]?.n).toBe(1);

    const lookupPath = `**/api/v1/platform/customer-setups/${receipt.setup.id}`;
    for (const [status, code] of [[503, 'UNAVAILABLE'], [409, 'STATE_CONFLICT']] as const) {
      await operator.route(lookupPath, (route) => route.fulfill({ status, json: { code, message: `Synthetic ${code}; check the original reference.` } }));
      await operator.getByRole('button', { name: 'Refresh this request', exact: true }).click();
      await expect(operator.getByText(`Synthetic ${code}; check the original reference.`, { exact: true })).toBeVisible();
      await expect(operator.locator('dl.metric-list').getByText(business, { exact: true })).toBeVisible();
      await expect(operator.getByRole('button', { name: 'Refresh this request', exact: true })).toBeEnabled();
      await operator.unroute(lookupPath);
    }
    await operator.route(lookupPath, (route) => route.fulfill({ status: 404, json: { code: 'NOT_FOUND', message: 'Synthetic original reference unavailable.' } }));
    await operator.getByRole('button', { name: 'Refresh this request', exact: true }).click();
    await expect(operator.getByText('Synthetic original reference unavailable.', { exact: true })).toBeVisible();
    await expect(operator.locator('dl.metric-list')).toHaveCount(0);
    await expect(operator.getByText(receipt.setup.id, { exact: true })).toBeVisible();
    await operator.unroute(lookupPath);
    await row.getByRole('button', { name: 'Review saved request', exact: true }).click();
    for (const [status, code] of [[401, 'UNAUTHENTICATED'], [403, 'FORBIDDEN'], [409, 'SESSION_CHANGED']] as const) {
      await operator.route(lookupPath, (route) => route.fulfill({ status, json: { code, message: 'Synthetic authority changed.' } }));
      await operator.getByRole('button', { name: 'Refresh this request', exact: true }).click();
      await expect(operator.getByRole('heading', { name: 'Check your current account', exact: true })).toBeVisible();
      await expect(operator.getByText(business, { exact: true })).toHaveCount(0);
      await expect(operator.getByText(ownerEmail, { exact: true })).toHaveCount(0);
      await expect(operator.getByRole('button', { name: 'Refresh this request', exact: true })).toHaveCount(0);
      await expect(operator.getByRole('button', { name: 'Save or recover setup request', exact: true })).toHaveCount(0);
      await expect(operator.getByText(receipt.setup.id, { exact: true })).toBeVisible();
      await operator.unroute(lookupPath);
      await operator.reload();
      await row.getByRole('button', { name: 'Review saved request', exact: true }).click();
    }

    // Fixture-only inserts make this exact request older than the legacy list's
    // 50-row window without inventing tenants or invoking any external provider.
    await inspect.query(`INSERT INTO bm.customer_setups(operator_user_id,command_key,intent,intent_sha256,owner_user_id,expires_at)
      SELECT x.operator_user_id,$2||g.n,source.intent,encode(sha256(convert_to(source.intent::text,'UTF8')),'hex'),x.owner_user_id,clock_timestamp()+interval '7 days'
      FROM bm.customer_setups x CROSS JOIN generate_series(1,50) AS g(n)
      CROSS JOIN LATERAL (SELECT jsonb_set(x.intent,'{business_name}',to_jsonb(($3||g.n)::text)) AS intent) source WHERE x.id=$1`,
    [receipt.setup.id, `synthetic-newer-${suffix}-`, `Synthetic newer ${suffix} `]);
    const ownerList = await ownerContext.request.get('/api/v1/me/customer-setups', { headers: { origin, 'x-bm-expected-session': ownerActor.sessionId } });
    expect(ownerList.status()).toBe(200);
    const olderItems = (await ownerList.json() as { items: { id: string }[] }).items;
    expect(olderItems).toHaveLength(50); expect(olderItems.some((item) => item.id === receipt.setup.id)).toBe(false);
    let malformedReviewFinished = false;
    await owner.route(`**/api/v1/me/customer-onboarding/${receipt.setup.id}`, async (route) => {
      // Delegation uses APIRequestContext, before Chromium adds fetch metadata.
      // Preserve the actual same-origin browser request while retaining its auth/session headers.
      const response = await route.fetch({ headers: { ...await route.request().allHeaders(), origin, 'sec-fetch-site': 'same-origin' } });
      expect(response.status()).toBe(200);
      const source = await response.json() as Record<string, unknown>;
      await route.fulfill({ response, json: { ...source, intent: null } }); malformedReviewFinished = true;
    });
    await owner.goto(`/customer-setup?setup=${receipt.setup.id}`);
    await expect(owner.getByText('The stored setup review is unreadable or does not match this account and reference. Refresh it; no confirmation is available.', { exact: true })).toBeVisible();
    await expect(owner.getByRole('checkbox')).toHaveCount(0);
    await expect(owner.getByRole('button', { name: 'Confirm my setup request', exact: true })).toHaveCount(0);
    await expect.poll(() => malformedReviewFinished).toBe(true);
    await owner.unroute(`**/api/v1/me/customer-onboarding/${receipt.setup.id}`);
    await owner.getByRole('button', { name: 'Refresh stored choices', exact: true }).click();
    await expect(owner.getByText('06:30:00 · America/New_York local time', { exact: true })).toBeVisible();
    await expect(owner.getByText('21:30:00 · America/New_York local time', { exact: true })).toBeVisible();
    await expect(owner.getByText(`${business} LLC`, { exact: true })).toBeVisible();
    // A missing acceptance target clears only this exact review, not the account.
    await owner.route(`**/api/v1/me/customer-setups/${receipt.setup.id}/accept`, (route) => route.fulfill({ status: 404, json: { code: 'NOT_FOUND', message: 'Synthetic acceptance target unavailable.' } }));
    await owner.getByLabel('I confirm this business, legal entity, location, time zone and both calendar cutoffs are the setup I requested.', { exact: true }).check();
    await owner.getByRole('button', { name: 'Confirm my setup request', exact: true }).click();
    await expect(owner.getByText('Synthetic acceptance target unavailable.', { exact: true })).toBeVisible();
    await expect(owner.getByRole('button', { name: 'Confirm my setup request', exact: true })).toHaveCount(0);
    await expect(owner.locator('dl.metric-list')).toHaveCount(0);
    await expect(owner.getByText(receipt.setup.id, { exact: true })).toBeVisible();
    await expect(owner.getByRole('heading', { name: 'Check your current account', exact: true })).toHaveCount(0);
    await owner.unroute(`**/api/v1/me/customer-setups/${receipt.setup.id}/accept`);
    await owner.getByRole('button', { name: 'Refresh stored choices', exact: true }).click();
    await expect(owner.getByRole('button', { name: 'Confirm my setup request', exact: true })).toBeVisible();
    let malformedAcceptanceFinished = false;
    await owner.route(`**/api/v1/me/customer-setups/${receipt.setup.id}/accept`, async (route) => {
      const response = await route.fetch(); expect(response.status()).toBe(200);
      await route.fulfill({ response, json: {} }); malformedAcceptanceFinished = true;
    });
    await owner.getByLabel('I confirm this business, legal entity, location, time zone and both calendar cutoffs are the setup I requested.', { exact: true }).check();
    await owner.getByRole('button', { name: 'Confirm my setup request', exact: true }).click();
    await expect(owner.getByText('Your confirmation may already be saved, but its receipt is unreadable. Check this original request before retrying.', { exact: true })).toBeVisible();
    await expect(owner.getByText(receipt.setup.id, { exact: true })).toBeVisible();
    await expect.poll(() => malformedAcceptanceFinished).toBe(true);
    await owner.unroute(`**/api/v1/me/customer-setups/${receipt.setup.id}/accept`);
    await owner.getByRole('button', { name: 'Refresh stored choices', exact: true }).click();
    await expect(owner.getByText('Your confirmation is saved. The operator must finish creating the business.', { exact: true })).toBeVisible();
    await operator.getByRole('button', { name: 'Refresh this request', exact: true }).click();
    let malformedProvisionFinished = false;
    await operator.route(`**/api/v1/platform/customer-setups/${receipt.setup.id}/provision`, async (route) => {
      const response = await route.fetch(); expect(response.status()).toBe(200);
      await route.fulfill({ response, json: {} }); malformedProvisionFinished = true;
    });
    await operator.getByRole('button', { name: 'Create the confirmed business', exact: true }).click();
    await operator.getByRole('dialog').getByRole('button', { name: 'Create business', exact: true }).click();
    await expect(operator.getByText('Creation may already be saved, but its receipt is unreadable. Keep this original setup reference and check its current status.', { exact: true })).toBeVisible();
    await expect(operator.getByText(receipt.setup.id, { exact: true })).toBeVisible();
    await expect.poll(() => malformedProvisionFinished).toBe(true);
    await operator.unroute(`**/api/v1/platform/customer-setups/${receipt.setup.id}/provision`);
    await operator.getByRole('button', { name: 'Refresh this request', exact: true }).click();
    await expect(operator.getByText('Business created — location setup still needs review', { exact: true }).last()).toBeVisible();
    const created = await inspect.query<{ tenant_id: string; location_id: string }>('SELECT tenant_id,location_id FROM bm.customer_setups WHERE id=$1', [receipt.setup.id]);
    const createdIds = created.rows[0];
    if (!createdIds?.tenant_id || !createdIds.location_id) throw new Error('Provisioned synthetic identities missing.');
    expect((await inspect.query<{ n: number }>('SELECT count(*)::int n FROM bm.tenant_memberships WHERE tenant_id=$1 AND user_id=$2', [createdIds.tenant_id, OPERATOR])).rows[0]?.n).toBe(0);
    await expect(operator.getByRole('button', { name: 'Open my location setup', exact: true })).toHaveCount(0);
    // Exercise authorization with the dashboard's required valid date query;
    // malformed requests return 400 before location authority is evaluated.
    const dashboardUrl = `/api/v1/locations/${createdIds.location_id}/dashboard?business_date=${new Date().toISOString().slice(0, 10)}`;
    const protectedRead = await operatorContext.request.get(dashboardUrl, { headers: { origin } });
    expect([401, 403, 404]).toContain(protectedRead.status());
    expect(await protectedRead.text()).not.toContain(business);

    await owner.getByRole('button', { name: 'Refresh stored choices', exact: true }).click();
    await owner.getByRole('button', { name: 'Open my location setup', exact: true }).click();
    await expect(owner).toHaveURL(new RegExp(`/setup\\?location=${createdIds.location_id}$`, 'u'));
    await expect(owner.getByRole('heading', { name: location, level: 1, exact: true })).toBeVisible();
    await expect(owner.getByText('Everything required is set up.', { exact: false })).toHaveCount(0);
    await expect(owner.getByRole('heading', { name: 'People and access', exact: false })).toBeVisible();
    const authorizedRead = await ownerContext.request.get(dashboardUrl, { headers: { origin } });
    expect(authorizedRead.status()).toBe(200);
    await info.attach('onboarding-proof-boundary', { body: 'Fresh synthetic identities and seeded passkey-labelled sessions; real HTTP/database commit, lost acknowledgment, reload recovery, exact stored calendar review and provisioning. No OTP/passkey ceremony, real message, provider activation, customer pilot or operational acceptance claimed.', contentType: 'text/plain' });
  } finally {
    try {
      for (const context of contexts) await context.close();
    } finally {
      try {
        for (const id of [OPERATOR, OWNER]) await inspect.query('UPDATE bm.customer_onboarding_recovery_users SET enabled=$2 WHERE user_id=$1', [id, oldUsers.rows.find((item) => item.user_id === id)?.enabled ?? false]);
        await inspect.query('UPDATE bm.customer_onboarding_recovery_control SET enabled=$1 WHERE singleton', [prior.rows[0]?.enabled ?? false]);
      } finally { await inspect.end(); }
    }
  }
});
