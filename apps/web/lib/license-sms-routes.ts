import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { confirmLicenseSmsPhone, databaseErrorCode, disableLicenseSmsPhone, licenseSmsContact, licenseSmsSettings, receiveLicenseSmsEvent, requestLicenseSmsPhone } from '@bm/database';
import { createTelnyxSmsTransport, parseTelnyxSmsEvent, telnyxSmsConfig, usSmsNumber, verifyTelnyxWebhook } from '@bm/integrations';
import { authenticatedContext, policyPool } from './server-context';
import { requireSameOrigin, requireSameOriginRead, uuidString } from './api-security';
import { posJsonRequest, readPosJson } from './pos-api';
import { consumeBusinessMutationRateLimit } from './business-rate-limit';

const headers = { 'cache-control': 'no-store, private', pragma: 'no-cache' };
const reply = (body: unknown, status = 200) => Response.json(body, { status, headers });
const failure = (status: number, message: string) => reply({ code: status === 422 ? 'INVALID_FIELDS' : status === 409 ? 'STATE_CONFLICT' : status === 429 ? 'RATE_LIMITED' : 'UNAVAILABLE', message }, status);
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function error(e: unknown) {
  const code = databaseErrorCode(e);
  return ['BM404', 'BM403', '42501'].includes(code) ? failure(404, 'SMS settings are unavailable here.')
    : code === 'BM409' ? failure(409, 'The license changed. Reload it before saving SMS choices.')
    : ['BM422', '22P02', '23514'].includes(code) ? failure(422, 'Check the phone, code and recipient choices.') : failure(503, 'SMS settings are unavailable. Please retry.');
}
async function current(request: Request) {
  if (!(request.method === 'GET' ? requireSameOriginRead(request) : requireSameOrigin(request))) return failure(403, 'Reload and try again.');
  const c = await authenticatedContext().catch(() => undefined);
  if (c === undefined) return failure(503, 'SMS settings are unavailable.');
  if (c === null) return failure(401, 'Sign in to continue.');
  if (c.policy.supportGrantId || !c.policy.tenantId || !['primary_owner', 'partner', 'manager'].includes(c.policy.membership?.role ?? '')) return failure(404, 'SMS settings are unavailable here.');
  if (request.method !== 'GET' && !consumeBusinessMutationRateLimit({ actorUserId: c.session.user.id, tenantId: c.policy.tenantId, operation: 'notifications.write' }).allowed) return failure(429, 'Wait a moment and try again.');
  return c;
}
function codeHash(challenge: string, code: string): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) throw Error('SMS code signing is unavailable.');
  return createHmac('sha256', secret).update(`fuel-hub-sms-v1:${challenge}:${code}`).digest('hex');
}
export async function smsContact(request: Request) {
  const c = await current(request); if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size) return failure(400, 'Invalid SMS settings request.');
  try {
    if (request.method === 'GET') return reply({ ...await licenseSmsContact(policyPool(), c.session.session.id), available: telnyxSmsConfig(process.env).enabled === true });
    if (!posJsonRequest(request)) return failure(400, 'Invalid SMS settings request.');
    const b: unknown = await readPosJson(request).catch(() => null);
    if (!object(b) || Object.keys(b).sort().join(',') !== 'action' || b.action !== 'disable') return failure(422, 'Invalid SMS settings request.');
    await disableLicenseSmsPhone(policyPool(), c.session.session.id); return reply({ ...await licenseSmsContact(policyPool(), c.session.session.id), available: telnyxSmsConfig(process.env).enabled === true });
  } catch (e) { return error(e); }
}
export async function smsPhoneRequest(request: Request) {
  const c = await current(request); if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size || !posJsonRequest(request)) return failure(400, 'Invalid phone request.');
  const b: unknown = await readPosJson(request).catch(() => null);
  if (!object(b) || Object.keys(b).sort().join(',') !== 'consent,phone' || b.consent !== true || !usSmsNumber(b.phone)) return failure(422, 'Enter your US phone with +1 and select SMS consent.');
  try {
    const config = telnyxSmsConfig(process.env);
    if (!config.enabled) return failure(409, 'SMS enrollment is not available yet.');
    const challenge = randomUUID(), code = String(randomInt(0, 1000000)).padStart(6, '0');
    const accepted = await requestLicenseSmsPhone(policyPool(), c.session.session.id, b.phone, challenge, codeHash(challenge, code));
    if (!accepted) return failure(429, 'Wait one minute before requesting another code. At most five codes per day.');
    // The authenticated recipient requested this ownership check. No manager can enroll another user.
    const otpCallback = new URL(config.callbackUrl ?? ''); otpCallback.pathname += '/verification';
    const result = await createTelnyxSmsTransport({ ...config, callbackUrl: otpCallback.href }).send({ to: b.phone, body: `Fuel Hub verification code: ${code}. Expires in 10 minutes. Reply STOP to opt out, HELP for help.`,
      phoneVerified: true, optedIn: true, currentlyAuthorized: true, optedOut: false, deliveryId: challenge });
    if (result.status !== 'accepted' && result.status !== 'unknown') return failure(503, 'The code could not be sent. Try later.');
    return reply({ challenge_id: challenge, message: 'If delivery is available, your verification code will arrive shortly.' });
  } catch (e) { return error(e); }
}
export async function smsPhoneConfirm(request: Request) {
  const c = await current(request); if (c instanceof Response) return c;
  if (new URL(request.url).searchParams.size || !posJsonRequest(request)) return failure(400, 'Invalid phone request.');
  const b: unknown = await readPosJson(request).catch(() => null);
  if (!object(b) || Object.keys(b).sort().join(',') !== 'challenge_id,code' || !uuidString(b.challenge_id) || typeof b.code !== 'string' || !/^\d{6}$/u.test(b.code)) return failure(422, 'Enter the six-digit code.');
  try {
    if (!await confirmLicenseSmsPhone(policyPool(), c.session.session.id, String(b.challenge_id), codeHash(String(b.challenge_id), b.code))) return failure(422, 'The code is incorrect or expired.');
    return reply({ ...await licenseSmsContact(policyPool(), c.session.session.id), available: telnyxSmsConfig(process.env).enabled === true });
  } catch (e) { return error(e); }
}
type LocationContext = { params: Promise<{ locationId: string; licenseId: string }> };
export async function smsLicenseSettings(request: Request, context: LocationContext) {
  const c = await current(request); if (c instanceof Response) return c;
  const p = await context.params, locationId = uuidString(p.locationId), licenseId = uuidString(p.licenseId);
  if (!locationId || !licenseId || new URL(request.url).searchParams.size) return failure(400, 'Invalid license request.');
  try {
    const input = { sessionId: c.session.session.id, locationId, licenseId };
    if (request.method === 'GET') return reply(await licenseSmsSettings(policyPool(), input));
    if (!posJsonRequest(request)) return failure(400, 'Invalid SMS choices.');
    const b: unknown = await readPosJson(request).catch(() => null);
    if (!object(b) || Object.keys(b).sort().join(',') !== 'members,revision,version' || !Number.isSafeInteger(b.revision) || Number(b.revision) < 0 || !Number.isSafeInteger(b.version) || Number(b.version) < 1 || !Array.isArray(b.members)
      || b.members.length > 100 || b.members.some(x => !uuidString(x)) || new Set(b.members).size !== b.members.length) return failure(422, 'Check the SMS recipient choices.');
    return reply(await licenseSmsSettings(policyPool(), { ...input, version: Number(b.version), revision: Number(b.revision), members: b.members as string[] }));
  } catch (e) { return error(e); }
}

async function readWebhook(request: Request): Promise<string | null> {
  const reader = request.body?.getReader(); if (!reader) return null;
  const parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) { const p = await reader.read(); if (p.done) break; size += p.value.byteLength; if (size > 32768) { await reader.cancel(); return null; } parts.push(p.value); }
    return Buffer.concat(parts).toString('utf8');
  } finally { reader.releaseLock(); }
}
export async function telnyxWebhook(request: Request) {
  const publicKey = process.env.TELNYX_PUBLIC_KEY ?? '', profile = process.env.TELNYX_MESSAGING_PROFILE_ID, from = process.env.TELNYX_FROM_NUMBER;
  if (!publicKey || !profile || !from) return failure(503, 'SMS callback unavailable.');
  const raw = await readWebhook(request).catch(() => null);
  if (raw === null) return failure(413, 'Invalid callback.');
  if (!verifyTelnyxWebhook(raw, request.headers.get('telnyx-signature-ed25519'), request.headers.get('telnyx-timestamp'), publicKey)) return failure(401, 'Invalid callback.');
  let body: unknown; try { body = JSON.parse(raw); } catch { return failure(400, 'Invalid callback.'); }
  const event = parseTelnyxSmsEvent(body);
  if (!event || event.profileId !== profile || (event.kind === 'status' ? event.from : event.to) !== from) return reply({ received: true });
  let deliveryId: string | null = null;
  if (event.kind === 'status') {
    // Telnyx signs the payload's original per-message webhook_url together with its
    // provider message ID. Bind through that authenticated URL, never the request query alone.
    const actual = new URL(request.url), expectedOrigin = process.env.APP_ORIGIN ?? process.env.BETTER_AUTH_URL;
    let signed: URL;
    try { signed = new URL(event.callbackUrl ?? ''); } catch { return failure(400, 'Invalid callback correlation.'); }
    deliveryId = uuidString(signed.searchParams.get('delivery_id'));
    if (!expectedOrigin || signed.origin !== expectedOrigin || signed.protocol !== 'https:' || signed.username || signed.password || signed.hash
      || signed.pathname !== actual.pathname || signed.searchParams.size !== 1 || actual.searchParams.size !== 1
      || !deliveryId || actual.searchParams.get('delivery_id') !== deliveryId) return failure(400, 'Invalid callback correlation.');
    if (actual.pathname.endsWith('/verification')) return reply({ received: true });
  }
  try {
    await receiveLicenseSmsEvent(policyPool(), { ...event, deliveryId, status: event.kind === 'status' ? event.status : null, errorCode: event.kind === 'status' ? event.errorCode : null });
    return reply({ received: true });
  } catch { return failure(503, 'SMS callback unavailable.'); }
}
