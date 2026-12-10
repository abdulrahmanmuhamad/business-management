import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseWorkerConfig } from '../../apps/worker/src/config.js';
import { expect, it } from 'vitest';
import { createTelnyxSmsTransport, parseTelnyxSmsEvent, verifyTelnyxWebhook, type SmsEnvelope } from '@bm/integrations';

const profile = randomUUID(), message = randomUUID();
const config = { enabled: true, registrationApproved: true, apiKey: 'synthetic-nonfunctional-key', from: '+12025550101', messagingProfileId: profile, callbackUrl: 'https://app.example.invalid/api/v1/webhooks/telnyx', allowedRecipients: ['+12025550102'] };
const envelope: SmsEnvelope = { to: '+12025550102', body: 'Fuel Hub: Sign in to review your license reminders.', phoneVerified: true, optedIn: true, currentlyAuthorized: true, optedOut: false, deliveryId: randomUUID() };
const accepted = () => Response.json({ data: { id: message, messaging_profile_id: profile, from: { phone_number: config.from }, to: [{ phone_number: envelope.to, status: 'queued' }] } });
it('does not contact Telnyx without explicit approval, verified ownership, consent, authority and staging allowlist', async () => {
  let count = 0; const send = async () => { count++; return accepted(); };
  for (const change of [{ enabled: false }, { registrationApproved: false }, { allowedRecipients: [] }, { from: '4434489009' }, { callbackUrl: 'http://app.example.invalid/callback' }]) {
    expect((await createTelnyxSmsTransport({ ...config, ...change }, send).send(envelope)).status).not.toBe('accepted');
  }
  const transport = createTelnyxSmsTransport(config, send);
  for (const change of [{ optedOut: true }, { optedIn: false }, { phoneVerified: false }, { currentlyAuthorized: false }, { to: '2025550102' }, { deliveryId: '' }]) {
    expect((await transport.send({ ...envelope, ...change })).status).not.toBe('accepted');
  }
  expect(count).toBe(0);
});
it('sends once to a fixed host and returns acceptance without claiming delivery', async () => {
  let calls = 0;
  const transport = createTelnyxSmsTransport(config, async (url, init) => {
    calls++; expect(url).toBe('https://api.telnyx.com/v2/messages'); expect(init.redirect).toBe('error');
    const body = JSON.parse(String(init.body)); expect(body).toMatchObject({ to: envelope.to, from: config.from, messaging_profile_id: profile, text: envelope.body, type: 'SMS' });
    expect(new URL(body.webhook_url).searchParams.get('delivery_id')).toBe(envelope.deliveryId);
    return accepted();
  });
  expect(await transport.send(envelope)).toEqual({ status: 'accepted', messageSid: message }); expect(calls).toBe(1);
});
it('keeps uncertain outcomes unknown, refuses provider rejections and never retries automatically', async () => {
  for (const [status, outcome] of [[400, 'refused'], [401, 'unconfigured'], [403, 'unconfigured'], [429, 'refused'], [500, 'unknown'], [302, 'unknown']] as const) {
    let calls = 0;
    expect(await createTelnyxSmsTransport(config, async () => { calls++; return new Response(null, { status }); }).send(envelope)).toEqual({ status: outcome });
    expect(calls).toBe(1);
  }
  expect(await createTelnyxSmsTransport(config, async () => { throw Error('private diagnostic'); }).send(envelope)).toEqual({ status: 'unknown' });
  for (const body of [{ data: { id: message } }, { data: { id: message, messaging_profile_id: randomUUID() } }])
    expect(await createTelnyxSmsTransport(config, async () => Response.json(body)).send(envelope)).toEqual({ status: 'unknown' });
  expect(await createTelnyxSmsTransport(config, async () => new Response('x'.repeat(33000))).send(envelope)).toEqual({ status: 'unknown' });
});
const pair = generateKeyPairSync('ed25519');
const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
const timestamp = '1796878800', now = Number(timestamp) * 1000;
it('authenticates exact raw body, rejects stale/future timestamps, malformed keys and tampering', () => {
  const raw = JSON.stringify({ synthetic: true });
  const signature = sign(null, Buffer.from(`${timestamp}|${raw}`), pair.privateKey).toString('base64');
  expect(verifyTelnyxWebhook(raw, signature, timestamp, publicKey, now)).toBe(true);
  expect(verifyTelnyxWebhook(raw + ' ', signature, timestamp, publicKey, now)).toBe(false);
  for (const delta of [-301000, 301000]) expect(verifyTelnyxWebhook(raw, signature, timestamp, publicKey, now + delta)).toBe(false);
  expect(verifyTelnyxWebhook(raw, signature, timestamp, 'bad-key', now)).toBe(false);
  expect(verifyTelnyxWebhook(raw, null, timestamp, publicKey, now)).toBe(false);
});
function event(type = 'message.finalized', status = 'delivered') {
  return { data: { id: randomUUID(), event_type: type, occurred_at: '2026-12-10T05:00:00Z', payload: { id: message, messaging_profile_id: profile, type: 'SMS', direction: 'outbound', from: { phone_number: config.from }, to: [{ phone_number: envelope.to, status }], text: 'private text', errors: [] as { code: string; detail: string }[] } } };
}
it('extracts only minimal signed delivery facts and preserves carrier failure codes', () => {
  const input = event('message.finalized', 'delivery_failed'); input.data.payload.errors = [{ code: '40010', detail: 'private diagnostic' }];
  const parsed = parseTelnyxSmsEvent(input); expect(parsed).toMatchObject({ kind: 'status', status: 'delivery_failed', errorCode: '40010' });
  expect(JSON.stringify(parsed)).not.toMatch(/private/);
  expect(parseTelnyxSmsEvent(event('message.sent', 'delivered'))).toBeNull();
  expect(parseTelnyxSmsEvent(event('message.finalized', 'queued'))).toBeNull();
});
it('recognizes STOP and HELP but never restores consent from START or unrelated content', () => {
  const input = event('message.received'); input.data.payload.direction = 'inbound';
  input.data.payload.from.phone_number = envelope.to; const target = input.data.payload.to[0]; if (!target) throw Error('Missing fixture target'); target.phone_number = config.from;
  for (const text of ['STOP', ' unsubscribe ', 'QUIT']) { input.data.payload.text = text; expect(parseTelnyxSmsEvent(input)).toMatchObject({ kind: 'stop' }); }
  input.data.payload.text = 'HELP'; expect(parseTelnyxSmsEvent(input)).toMatchObject({ kind: 'help' });
  input.data.payload.text = 'START'; expect(parseTelnyxSmsEvent(input)).toBeNull();
});

it('fails closed for incomplete deployment configuration and keeps local testing offline', async () => {
  const { telnyxSmsConfig } = await import('@bm/integrations');
  expect(telnyxSmsConfig({})).toEqual({ enabled: false });
  const env = { LICENSE_SMS_ENABLED: 'true', TELNYX_REGISTRATION_APPROVED: 'true', TELNYX_KEYWORDS_CONFIGURED: 'true', BM_ENV: 'staging', APP_ORIGIN: 'https://app.example.invalid', TELNYX_API_KEY: config.apiKey,
    TELNYX_PUBLIC_KEY: publicKey, TELNYX_FROM_NUMBER: config.from, TELNYX_MESSAGING_PROFILE_ID: profile, SMS_SUPPORT_EMAIL: 'help@example.invalid', SMS_BUSINESS_LEGAL_NAME: 'Synthetic Test LLC', LICENSE_SMS_ALLOWED_RECIPIENTS: envelope.to };
  expect(telnyxSmsConfig(env)).toMatchObject({ enabled: true, registrationApproved: true, allowedRecipients: [envelope.to] });
  for (const change of [{ TELNYX_REGISTRATION_APPROVED: 'false' }, { TELNYX_KEYWORDS_CONFIGURED: 'false' }, { SMS_BUSINESS_LEGAL_NAME: '' }, { SMS_SUPPORT_EMAIL: '' }, { BM_ENV: 'test' }, { LICENSE_SMS_ALLOWED_RECIPIENTS: '' }, { TELNYX_PUBLIC_KEY: 'bad' }]) expect(() => telnyxSmsConfig({ ...env, ...change })).toThrow();
});

it('keeps pre-build configuration checks independent of compiled workspace packages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-sms-config-'));
  try {
    const path = join(dir, 'config.ts'); copyFileSync('apps/worker/src/config.ts', path);
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { parseWorkerConfig } from ${JSON.stringify(pathToFileURL(path).href)}; console.log(parseWorkerConfig({WORKER_ENABLED:'false'}).enabled)`], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0); expect(result.stdout.trim()).toBe('false');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
it('keeps web and worker SMS deployment gates equivalent', async () => {
  const { telnyxSmsConfig } = await import('@bm/integrations');
  const env = { WORKER_ENABLED: 'true', WORKER_DATABASE_URL: 'postgresql://synthetic@postgres/synthetic_staging', PRIVATE_OBJECT_STORAGE_ROOT: '/synthetic', PNC_OCR_PYTHON: '/usr/local/bin/python3.12', PNC_OCR_PACKAGES: '/opt/pnc-ocr/packages',
    LICENSE_SMS_ENABLED: 'true', TELNYX_REGISTRATION_APPROVED: 'true', TELNYX_KEYWORDS_CONFIGURED: 'true', BM_ENV: 'staging', APP_ORIGIN: 'https://app.example.invalid', TELNYX_API_KEY: config.apiKey, TELNYX_PUBLIC_KEY: publicKey, TELNYX_FROM_NUMBER: config.from, TELNYX_MESSAGING_PROFILE_ID: profile, SMS_SUPPORT_EMAIL: 'help@example.invalid', SMS_BUSINESS_LEGAL_NAME: 'Synthetic LLC', LICENSE_SMS_ALLOWED_RECIPIENTS: envelope.to };
  expect(parseWorkerConfig(env).licenseSms).toEqual(telnyxSmsConfig(env));
  for (const change of [{ TELNYX_REGISTRATION_APPROVED: 'false' }, { TELNYX_KEYWORDS_CONFIGURED: 'false' }, { SMS_BUSINESS_LEGAL_NAME: '' }, { LICENSE_SMS_ALLOWED_RECIPIENTS: '' }, { TELNYX_PUBLIC_KEY: 'bad' }, { TELNYX_FROM_NUMBER: 'bad' }, { SMS_SUPPORT_EMAIL: '' }]) {
    expect(() => parseWorkerConfig({ ...env, ...change })).toThrow(); expect(() => telnyxSmsConfig({ ...env, ...change })).toThrow();
  }
});
it('retains provider-final send failures and uncertain delivery as explicit outcomes', () => {
  expect(parseTelnyxSmsEvent(event('message.finalized', 'sending_failed'))).toMatchObject({ kind: 'status', status: 'delivery_failed' });
  expect(parseTelnyxSmsEvent(event('message.finalized', 'delivery_unconfirmed'))).toMatchObject({ kind: 'status', status: 'delivery_unconfirmed' });
  expect(parseTelnyxSmsEvent(event('message.sent', 'sending_failed'))).toBeNull();
});
