import { createHmac, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const calls = vi.hoisted(() => ({ context: vi.fn(), pool: vi.fn(), contact: vi.fn(), request: vi.fn(), confirm: vi.fn(), disable: vi.fn(), settings: vi.fn(), callback: vi.fn(), rate: vi.fn(), transport: vi.fn(), send: vi.fn() }));
vi.mock('../../apps/web/lib/server-context.js', () => ({ authenticatedContext: calls.context, policyPool: calls.pool }));
vi.mock('../../apps/web/lib/business-rate-limit.js', () => ({ consumeBusinessMutationRateLimit: calls.rate }));
vi.mock('@bm/database', async original => ({ ...await original<object>(), licenseSmsContact: calls.contact, requestLicenseSmsPhone: calls.request, confirmLicenseSmsPhone: calls.confirm, disableLicenseSmsPhone: calls.disable, licenseSmsSettings: calls.settings, receiveLicenseSmsEvent: calls.callback }));
vi.mock('@bm/integrations', async original => ({ ...await original<object>(), createTelnyxSmsTransport: calls.transport }));
import { smsContact, smsLicenseSettings, smsPhoneConfirm, smsPhoneRequest, telnyxWebhook } from '../../apps/web/lib/license-sms-routes.js';
const origin = 'https://app.example.invalid', sid = randomUUID(), tenant = randomUUID(), actor = randomUUID(), profile = randomUUID(), location = randomUUID(), license = randomUUID(), delivery = randomUUID();
const pair = generateKeyPairSync('ed25519'), publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
function request(path = '/api/v1/me/license-sms', method = 'GET', body: unknown = null, headers: Record<string, string> = {}) {
  return new Request(origin + path, { method, headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
}
function enable() {
  for (const [key, value] of Object.entries({ LICENSE_SMS_ENABLED: 'true', TELNYX_REGISTRATION_APPROVED: 'true', TELNYX_KEYWORDS_CONFIGURED: 'true', BM_ENV: 'staging', APP_ORIGIN: origin, TELNYX_API_KEY: 'synthetic-nonfunctional-key', TELNYX_PUBLIC_KEY: publicKey, TELNYX_FROM_NUMBER: '+12025550101', TELNYX_MESSAGING_PROFILE_ID: profile, SMS_SUPPORT_EMAIL: 'help@example.invalid', SMS_BUSINESS_LEGAL_NAME: 'Synthetic LLC', LICENSE_SMS_ALLOWED_RECIPIENTS: '+12025550102' })) vi.stubEnv(key, value);
}
beforeEach(() => {
  Object.values(calls).forEach(x => x.mockReset()); vi.stubEnv('BETTER_AUTH_URL', origin); vi.stubEnv('BETTER_AUTH_SECRET', 'synthetic-sms-hmac-secret-not-live-0000000000000'); vi.stubEnv('LICENSE_SMS_ENABLED', 'false');
  calls.context.mockResolvedValue({ session: { user: { id: actor }, session: { id: sid } }, policy: { tenantId: tenant, membership: { role: 'primary_owner' } } });
  calls.pool.mockReturnValue({ synthetic: true }); calls.rate.mockReturnValue({ allowed: true }); calls.contact.mockResolvedValue({ phone: null, verified: false, opted_in: false, challenge_id: null });
  calls.request.mockResolvedValue(true); calls.confirm.mockResolvedValue(true); calls.transport.mockReturnValue({ send: calls.send }); calls.send.mockResolvedValue({ status: 'accepted', messageSid: randomUUID() }); calls.callback.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllEnvs());
it('does not expose SMS to unsigned, employee or support sessions and rejects cross-origin writes', async () => {
  expect((await smsPhoneRequest(request(undefined, 'POST', {}, { origin: 'https://other.example.invalid' }))).status).toBe(403); expect(calls.context).not.toHaveBeenCalled();
  for (const policy of [null, { tenantId: tenant, membership: { role: 'employee' } }, { tenantId: tenant, membership: { role: 'primary_owner' }, supportGrantId: randomUUID() }]) {
    calls.context.mockResolvedValueOnce(policy === null ? null : { session: { user: { id: actor }, session: { id: sid } }, policy });
    expect((await smsContact(request())).status).toBe(policy === null ? 401 : 404);
  }
  expect(calls.pool).not.toHaveBeenCalled(); expect(calls.transport).not.toHaveBeenCalled();
});
it('leaves enrollment disabled by default and validates explicit consent and self-owned fields', async () => {
  const response = await smsContact(request()); expect(await response.json()).toMatchObject({ available: false }); expect(response.headers.get('cache-control')).toBe('no-store, private');
  const body = { phone: '+12025550102', consent: true };
  expect((await smsPhoneRequest(request(undefined, 'POST', body))).status).toBe(409);
  enable(); for (const value of [{ ...body, consent: false }, { ...body, phone: '2025550102' }, { ...body, membership_id: randomUUID() }]) expect((await smsPhoneRequest(request(undefined, 'POST', value))).status).toBe(422);
  expect(calls.request).not.toHaveBeenCalled(); expect(calls.transport).not.toHaveBeenCalled();
});
it('stores only the HMAC of an ownership code and never returns the code or private provider errors', async () => {
  enable(); const response = await smsPhoneRequest(request(undefined, 'POST', { phone: '+12025550102', consent: true })); expect(response.status).toBe(200);
  const result = await response.json(), envelope = calls.send.mock.calls[0]?.[0]; const code = /code: (\d{6})/u.exec(envelope.body)?.[1]; expect(code).toMatch(/^\d{6}$/u);
  const hash = createHmac('sha256', process.env.BETTER_AUTH_SECRET ?? '').update(`fuel-hub-sms-v1:${result.challenge_id}:${code}`).digest('hex');
  expect(calls.request).toHaveBeenCalledWith({ synthetic: true }, sid, '+12025550102', result.challenge_id, hash); expect(JSON.stringify(result)).not.toContain(code);
  expect(calls.transport.mock.calls[0]?.[0].callbackUrl).toBe(`${origin}/api/v1/webhooks/telnyx/verification`);
  calls.request.mockResolvedValue(false); calls.send.mockClear(); expect((await smsPhoneRequest(request(undefined, 'POST', { phone: '+12025550102', consent: true }))).status).toBe(429); expect(calls.send).not.toHaveBeenCalled();
});
it('validates confirmation, versions and independent SMS revision without trusting another membership', async () => {
  expect((await smsPhoneConfirm(request(undefined, 'POST', { challenge_id: randomUUID(), code: '12345' }))).status).toBe(422);
  calls.confirm.mockResolvedValue(false); expect((await smsPhoneConfirm(request(undefined, 'POST', { challenge_id: randomUUID(), code: '123456' }))).status).toBe(422);
  const params = { params: Promise.resolve({ locationId: location, licenseId: license }) };
  calls.settings.mockResolvedValue({ version: 4, revision: 2, recipients: [], deliveries: [] });
  expect((await smsLicenseSettings(request(undefined, 'PUT', { version: 4, revision: 1, members: [] }), params)).status).toBe(200);
  expect(calls.settings).toHaveBeenCalledWith({ synthetic: true }, { sessionId: sid, locationId: location, licenseId: license, version: 4, revision: 1, members: [] });
});
function callback(body: string, signature?: string) {
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request(`${origin}/api/v1/webhooks/telnyx?delivery_id=${delivery}`, { method: 'POST', headers: { 'telnyx-timestamp': ts, 'telnyx-signature-ed25519': signature ?? sign(null, Buffer.from(`${ts}|${body}`), pair.privateKey).toString('base64') }, body });
}
function event() { return { data: { id: randomUUID(), event_type: 'message.finalized', occurred_at: new Date().toISOString(), payload: { id: randomUUID(), messaging_profile_id: profile, direction: 'outbound', type: 'SMS', webhook_url: `${origin}/api/v1/webhooks/telnyx?delivery_id=${delivery}`, from: { phone_number: '+12025550101' }, to: [{ phone_number: '+12025550102', status: 'delivery_failed' }], errors: [{ code: '40010', detail: 'private provider text' }], text: 'private license text' } } }; }
it('accepts only signed, bounded callbacks with exact profile/sender and minimal correlated delivery facts', async () => {
  enable(); const body = JSON.stringify(event());
  expect((await telnyxWebhook(callback(body, 'bad'))).status).toBe(401); expect(calls.callback).not.toHaveBeenCalled();
  expect((await telnyxWebhook(callback('x'.repeat(33000)))).status).toBe(413); expect(calls.callback).not.toHaveBeenCalled();
  const other = event(); other.data.payload.messaging_profile_id = randomUUID(); expect((await telnyxWebhook(callback(JSON.stringify(other)))).status).toBe(200); expect(calls.callback).not.toHaveBeenCalled();
  expect((await telnyxWebhook(callback(body))).status).toBe(200); const parsed = calls.callback.mock.calls[0]?.[1]; expect(parsed).toMatchObject({ kind: 'status', deliveryId: delivery, status: 'delivery_failed', errorCode: '40010' }); expect(JSON.stringify(parsed)).not.toMatch(/private/);
  calls.callback.mockRejectedValue(Error('private diagnostic')); const unavailable = await telnyxWebhook(callback(body)); expect(unavailable.status).toBe(503); expect(await unavailable.text()).not.toContain('private diagnostic');
});

it('requires the authenticated per-message callback address before associating a delivery', async () => {
  enable(); const valid = event(), body = JSON.stringify(valid);
  const redirected = callback(body); const changed = new URL(redirected.url); changed.searchParams.set('delivery_id', randomUUID());
  expect((await telnyxWebhook(new Request(changed, redirected))).status).toBe(400); expect(calls.callback).not.toHaveBeenCalled();
  const missing = event(); missing.data.payload.webhook_url = '';
  expect((await telnyxWebhook(callback(JSON.stringify(missing)))).status).toBe(400); expect(calls.callback).not.toHaveBeenCalled();
  const foreign = event(); foreign.data.payload.webhook_url = `https://other.example.invalid/api/v1/webhooks/telnyx?delivery_id=${delivery}`;
  expect((await telnyxWebhook(callback(JSON.stringify(foreign)))).status).toBe(400); expect(calls.callback).not.toHaveBeenCalled();
});

it('requires origin evidence on protected settings reads before using a settings response', async () => {
  const params = { params: Promise.resolve({ locationId: location, licenseId: license }) };
  const missingOrigin = new Request(`${origin}/api/v1/locations/${location}/licenses/${license}/sms`);
  expect((await smsLicenseSettings(missingOrigin, params)).status).toBe(403);
  expect(calls.context).not.toHaveBeenCalled(); expect(calls.settings).not.toHaveBeenCalled();
  calls.settings.mockResolvedValue({ version: 4, revision: 2, recipients: [], deliveries: [] });
  const result = await smsLicenseSettings(request(`/api/v1/locations/${location}/licenses/${license}/sms`), params);
  expect(result.status).toBe(200); expect(await result.json()).toMatchObject({ version: 4, revision: 2 });
});
