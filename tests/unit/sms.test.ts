import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTwilioSmsTransport, type SmsEnvelope, type TwilioSmsConfig } from '../../packages/integrations/src/sms.js';

const accountSid = `AC${'a'.repeat(32)}`, apiKeySid = `SK${'b'.repeat(32)}`, messagingServiceSid = `MG${'c'.repeat(32)}`, messageSid = `SM${'d'.repeat(32)}`;
const deliveryId = '10000000-0000-4000-8000-000000000001';
const config = (): TwilioSmsConfig => ({ enabled: true, accountSid, apiKeySid, apiKeySecret: 'synthetic-secret', messagingServiceSid,
  statusCallbackUrl: 'https://business.example.invalid/api/webhooks/twilio/status', validityPeriodSeconds: 1800, timeoutMs: 1000 });
const envelope = (): SmsEnvelope => ({ to: '+15550001111', body: 'A license needs renewal. Sign in to review its renewal approach.',
  phoneVerified: true, optedIn: true, currentlyAuthorized: true, optedOut: false, deliveryId });
const accepted = () => ({ sid: messageSid, account_sid: accountSid, messaging_service_sid: messagingServiceSid, to: envelope().to,
  status: 'accepted', direction: 'outbound-api', error_code: null, body: envelope().body });
function response(value: unknown = accepted(), status = 201) { return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } }); }

describe('inactive Twilio SMS transport foundation', () => {
  afterEach(() => vi.restoreAllMocks());
  it('defaults to disabled even when recipient permissions are true', async () => {
    const send = vi.fn();
    expect(await createTwilioSmsTransport({}, send).send(envelope())).toEqual({ status: 'disabled' });
    expect(await createTwilioSmsTransport({ ...config(), enabled: false }, send).send(envelope())).toEqual({ status: 'disabled' });
    expect(send).not.toHaveBeenCalled();
  });
  it.each(['phoneVerified', 'optedIn', 'currentlyAuthorized'] as const)('suppresses an unverified, unconsenting or revoked recipient: %s', async gate => {
    const send = vi.fn(); const item = { ...envelope(), [gate]: false };
    expect(await createTwilioSmsTransport(config(), send).send(item)).toEqual({ status: 'suppressed' });
    expect(send).not.toHaveBeenCalled();
  });
  it('does not send after opt-out, missing opt-out state or an already cancelled worker operation', async () => {
    const send = vi.fn(), transport = createTwilioSmsTransport(config(), send);
    expect(await transport.send({ ...envelope(), optedOut: true })).toEqual({ status: 'opted_out' });
    const missing = { ...envelope() } as Partial<SmsEnvelope>; delete missing.optedOut;
    expect(await transport.send(missing as SmsEnvelope)).toEqual({ status: 'suppressed' });
    expect(await transport.send({ ...envelope(), signal: AbortSignal.abort() })).toEqual({ status: 'suppressed' });
    expect(send).not.toHaveBeenCalled();
  });
  it('posts only the bounded form to the fixed account endpoint with API-key Basic auth and no redirect', async () => {
    const send = vi.fn(async () => response()); const input = { ...envelope(), body: 'Renewal & safety: café details\nSign in.' };
    expect(await createTwilioSmsTransport(config(), send).send(input)).toEqual({ status: 'accepted', messageSid });
    expect(send).toHaveBeenCalledTimes(1);
    const [url, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe(`Basic ${Buffer.from(`${apiKeySid}:synthetic-secret`).toString('base64')}`);
    expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(headers.has('idempotency-key')).toBe(false);
    const data = new URLSearchParams(String(init.body));
    expect(Object.fromEntries(data)).toEqual({ MessagingServiceSid: messagingServiceSid, To: input.to, Body: input.body,
      StatusCallback: `https://business.example.invalid/api/webhooks/twilio/status?delivery_id=${deliveryId}`, ValidityPeriod: '1800' });
  });
  it('supports a configured callback without adding a delivery correlation when none is supplied', async () => {
    const send = vi.fn(async () => response()); const withoutId = { ...envelope() }; delete withoutId.deliveryId;
    await createTwilioSmsTransport(config(), send).send(withoutId);
    const [, init] = send.mock.calls[0] as unknown as [string, RequestInit];
    expect(new URLSearchParams(String(init.body)).get('StatusCallback')).toBe(config().statusCallbackUrl);
  });
  it.each([
    { accountSid: '../../untrusted' }, { apiKeySid: accountSid }, { apiKeySecret: '' }, { apiKeySecret: 'private\nsecret' },
    { messagingServiceSid: accountSid }, { statusCallbackUrl: 'http://business.example.invalid/status' },
    { statusCallbackUrl: 'https://user:password@business.example.invalid/status' }, { statusCallbackUrl: 'javascript:alert(1)' },
    { statusCallbackUrl: 'https://business.example.invalid/status#fragment' }, { statusCallbackUrl: 'https://business.example.invalid/status?delivery_id=ambiguous' },
    { validityPeriodSeconds: 0 }, { validityPeriodSeconds: 3601 }, { validityPeriodSeconds: 1.5 }, { timeoutMs: 0 }, { timeoutMs: 10001 }
  ])('does not call a provider with invalid configuration %#', async change => {
    const send = vi.fn();
    expect(await createTwilioSmsTransport({ ...config(), ...change }, send).send(envelope())).toEqual({ status: 'unconfigured' });
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    { to: '5550001111' }, { to: '+05550001111' }, { to: '+15550001111 ' }, { to: `+1${'5'.repeat(15)}` },
    { body: '' }, { body: '   ' }, { body: 'x'.repeat(1601) }, { body: 'private\u0000body' }, { deliveryId: 'not-a-delivery-uuid' }
  ])('refuses invalid recipient/body/correlation fields before networking %#', async change => {
    const send = vi.fn();
    expect(await createTwilioSmsTransport(config(), send).send({ ...envelope(), ...change })).toEqual({ status: 'refused' });
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    { account_sid: `AC${'1'.repeat(32)}` }, { messaging_service_sid: `MG${'1'.repeat(32)}` }, { sid: 'not-a-message-sid' },
    { to: '+15550002222' }, { status: 'scheduled' }, { direction: 'inbound' }, { error_code: 12345 }
  ])('treats a mismatched or impossible success as unknown, never a safe retry %#', async change => {
    const send = vi.fn(async () => response({ ...accepted(), ...change }));
    expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'unknown' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403])('classifies HTTP %s as unconfigured without exposing provider details', async status => {
    const send = vi.fn(async () => response({ message: 'private credentials/body' }, status));
    expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'unconfigured' });
  });
  it('marks an explicit 21610 recipient opt-out and never automatically sends a replacement', async () => {
    const send = vi.fn(async () => response({ code: 21610, message: 'private recipient text' }, 400));
    expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'opted_out' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('also recognizes a verified created resource already reporting recipient opt-out', async () => {
    const send = vi.fn(async () => response({ ...accepted(), status: 'failed', error_code: 21610 }));
    expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'opted_out' });
  });
  it('allows retry only after a definitive rate rejection, without performing one itself', async () => {
    for (const rejected of [response({ code: 20429 }, 429), new Response('Rate limit', { status: 429 }), response({ code: 20429 }, 400)]) {
      const send = vi.fn(async () => rejected);
      expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'retryable' });
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
  it.each([400, 404, 422])('classifies other definitive HTTP %s rejections as refused', async status => {
    const send = vi.fn(async () => response({ code: 21211, message: 'private phone number' }, status));
    expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'refused' });
  });
  it.each([200, 202, 302, 500, 503])('leaves unexpected HTTP %s or server failure unknown', async status => {
    const send = vi.fn(async () => response(accepted(), status));
    expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'unknown' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('does not mistake malformed, oversized or truncated success bodies for accepted messages', async () => {
    for (const body of ['{', 'null', '[]', JSON.stringify({ ...accepted(), body: 'x'.repeat(40_000) })]) {
      const send = vi.fn(async () => new Response(body, { status: 201 }));
      expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'unknown' });
    }
  });
  it('records a network timeout or uncertain send as unknown without logging secrets or private text', async () => {
    const log = vi.spyOn(console, 'log'), warning = vi.spyOn(console, 'warn'), error = vi.spyOn(console, 'error');
    const send = vi.fn(async () => { throw Error('private synthetic-secret +15550001111 original message'); });
    expect(await createTwilioSmsTransport(config(), send).send(envelope())).toEqual({ status: 'unknown' });
    expect(send).toHaveBeenCalledTimes(1); expect(log).not.toHaveBeenCalled(); expect(warning).not.toHaveBeenCalled(); expect(error).not.toHaveBeenCalled();
  });
  it('aborts a provider request at its bounded deadline without retrying', async () => {
    const send = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('private diagnostic', 'AbortError')), { once: true });
    }));
    expect(await createTwilioSmsTransport({ ...config(), timeoutMs: 10 }, send).send(envelope())).toEqual({ status: 'unknown' });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('bounds a success-body stream stalled after response headers', async () => {
    let cancelled = false;
    const send = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } }), { status: 201 }));
    expect(await createTwilioSmsTransport({ ...config(), timeoutMs: 10 }, send).send(envelope())).toEqual({ status: 'unknown' });
    expect(cancelled).toBe(true); expect(send).toHaveBeenCalledTimes(1);
  });
  it('retains the initial activation decision when its source config object later changes', async () => {
    const source = { ...config(), enabled: false }; const send = vi.fn(); const transport = createTwilioSmsTransport(source, send);
    source.enabled = true;
    expect(await transport.send(envelope())).toEqual({ status: 'disabled' }); expect(send).not.toHaveBeenCalled();
  });
});
