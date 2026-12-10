import { createPublicKey, verify } from 'node:crypto';
import type { SmsEnvelope, SmsFetch, SmsOutcome, SmsTransport } from './sms.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
// Validates +1 NANP syntax. The Telnyx profile must separately restrict destinations to US.
export const usSmsNumber = (value: unknown): value is string => typeof value === 'string' && /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/u.test(value);
export interface TelnyxSmsConfig {
  readonly enabled?: boolean; readonly apiKey?: string; readonly from?: string;
  readonly messagingProfileId?: string; readonly callbackUrl?: string;
  /** Registration approval is an explicit operational gate, independent of a funded account. */
  readonly registrationApproved?: boolean;
  /** Staging must supply an explicit recipient allowlist. Production may omit it. */
  readonly allowedRecipients?: readonly string[];
}
export function telnyxSmsConfig(env: Readonly<Record<string, string | undefined>>): TelnyxSmsConfig {
  for (const name of ['LICENSE_SMS_ENABLED', 'TELNYX_REGISTRATION_APPROVED']) {
    if (env[name] !== undefined && !['true', 'false'].includes(env[name] ?? '')) throw Error('Invalid SMS delivery mode.');
  }
  if (env.LICENSE_SMS_ENABLED !== 'true') return { enabled: false };
  const allowedRecipients = env.LICENSE_SMS_ALLOWED_RECIPIENTS?.split(',').map(x => x.trim()).filter(Boolean);
  if (!['staging', 'production'].includes(env.BM_ENV ?? '') || env.TELNYX_REGISTRATION_APPROVED !== 'true'
    || !/^https:\/\/[a-z0-9.-]+$/u.test(env.APP_ORIGIN ?? '') || !env.TELNYX_API_KEY?.trim()
    || !usSmsNumber(env.TELNYX_FROM_NUMBER) || !uuid.test(env.TELNYX_MESSAGING_PROFILE_ID ?? '')
    || !/^[A-Za-z0-9+/]{43}=$/u.test(env.TELNYX_PUBLIC_KEY ?? '')
    || env.TELNYX_KEYWORDS_CONFIGURED !== 'true' || !env.SMS_BUSINESS_LEGAL_NAME?.trim()
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(env.SMS_SUPPORT_EMAIL ?? '')
    || env.BM_ENV === 'staging' && !allowedRecipients?.length || allowedRecipients?.some(x => !usSmsNumber(x))) {
    throw Error('SMS requires approved registration, complete private server configuration and a staging recipient allowlist.');
  }
  return { enabled: true, registrationApproved: true, apiKey: env.TELNYX_API_KEY,
    from: env.TELNYX_FROM_NUMBER, messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID ?? '',
    callbackUrl: `${env.APP_ORIGIN}/api/v1/webhooks/telnyx`, ...(allowedRecipients === undefined ? {} : { allowedRecipients }) };
}
async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader(); if (!reader) return null;
  const chunks: Uint8Array[] = []; let size = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted(); const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > 32768) { await reader.cancel(); return null; }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch { return null; } finally { signal.removeEventListener('abort', abort); reader.releaseLock(); }
}
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** One request only. Timeouts, 5xx and malformed acceptance stay unknown; never blindly resend. */
export function createTelnyxSmsTransport(config: TelnyxSmsConfig = {}, request: SmsFetch = fetch): SmsTransport {
  const { enabled, registrationApproved, apiKey, from, messagingProfileId, callbackUrl } = config;
  const allowlist = config.allowedRecipients === undefined ? undefined : new Set(config.allowedRecipients);
  return { async send(envelope: SmsEnvelope): Promise<SmsOutcome> {
    if (enabled !== true || registrationApproved !== true) return { status: 'disabled' };
    if (envelope.optedOut) return { status: 'opted_out' };
    if (!envelope.phoneVerified || !envelope.optedIn || !envelope.currentlyAuthorized || envelope.signal?.aborted) return { status: 'suppressed' };
    if (!usSmsNumber(envelope.to) || allowlist !== undefined && !allowlist.has(envelope.to)) return { status: 'suppressed' };
    let callback: URL;
    try {
      callback = new URL(callbackUrl ?? '');
      if (callback.protocol !== 'https:' || callback.username || callback.password || callback.hash || callback.search) return { status: 'unconfigured' };
    } catch { return { status: 'unconfigured' }; }
    if (!apiKey || !/^[\x21-\x7e]{20,512}$/u.test(apiKey) || !usSmsNumber(from) || !uuid.test(messagingProfileId ?? '')) return { status: 'unconfigured' };
    if (!envelope.deliveryId || !uuid.test(envelope.deliveryId) || !envelope.body.trim() || envelope.body.length > 480 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(envelope.body)) return { status: 'refused' };
    callback.searchParams.set('delivery_id', envelope.deliveryId);
    const signal = AbortSignal.any([AbortSignal.timeout(5000), ...(envelope.signal ? [envelope.signal] : [])]);
    try {
      const response = await request('https://api.telnyx.com/v2/messages', {
        method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ from, to: envelope.to, text: envelope.body, messaging_profile_id: messagingProfileId, webhook_url: callback.href, type: 'SMS' })
      });
      if (response.status === 401 || response.status === 403) { await response.body?.cancel(); return { status: 'unconfigured' }; }
      if (response.status >= 400 && response.status < 500) { await response.body?.cancel(); return { status: 'refused' }; }
      if (response.status < 200 || response.status >= 300) { await response.body?.cancel(); return { status: 'unknown' }; }
      const body = await boundedJson(response, signal);
      const data = object(body) && object(body.data) ? body.data : null;
      if (!data || typeof data.id !== 'string' || !uuid.test(data.id) || data.messaging_profile_id !== messagingProfileId
        || !object(data.from) || data.from.phone_number !== from || !Array.isArray(data.to) || data.to.length !== 1
        || !object(data.to[0]) || data.to[0].phone_number !== envelope.to
        || !['queued', 'sending', 'sent', 'delivered'].includes(String(data.to[0].status))) return { status: 'unknown' };
      return { status: 'accepted', messageSid: data.id };
    } catch { return { status: 'unknown' }; }
  } };
}

/** Verify the exact raw bytes before parsing. Replay IDs are also deduplicated durably by the receiver. */
export function verifyTelnyxWebhook(raw: string, signature: string | null, timestamp: string | null, publicKey: string, now = Date.now()): boolean {
  if (Buffer.byteLength(raw) > 32768 || !timestamp || !/^\d{10,12}$/u.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300
    || !signature || !/^[A-Za-z0-9+/]{86}==$/u.test(signature) || !/^[A-Za-z0-9+/]{43}=$/u.test(publicKey)) return false;
  try {
    const bytes = Buffer.from(publicKey, 'base64');
    const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), bytes]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(`${timestamp}|${raw}`), key, Buffer.from(signature, 'base64'));
  } catch { return false; }
}

export type TelnyxSmsEvent = {
  readonly eventId: string; readonly messageId: string; readonly occurredAt: string;
  readonly profileId: string; readonly from: string; readonly to: string;
  readonly kind: 'status'; readonly callbackUrl: string | null; readonly status: 'sent' | 'delivered' | 'delivery_failed' | 'delivery_unconfirmed'; readonly errorCode: string | null;
} | {
  readonly eventId: string; readonly messageId: string; readonly occurredAt: string;
  readonly profileId: string; readonly from: string; readonly to: string;
  readonly kind: 'stop' | 'help';
};
/** Discard message contents and provider diagnostics. START never silently restores app consent. */
export function parseTelnyxSmsEvent(body: unknown): TelnyxSmsEvent | null {
  if (!object(body) || !object(body.data) || !object(body.data.payload)) return null;
  const data = body.data, p = body.data.payload;
  if (typeof data.id !== 'string' || !uuid.test(data.id) || typeof p.id !== 'string' || !uuid.test(p.id)
    || typeof data.occurred_at !== 'string' || !Number.isFinite(Date.parse(data.occurred_at))
    || typeof p.messaging_profile_id !== 'string' || !uuid.test(p.messaging_profile_id) || p.type !== 'SMS'
    || !object(p.from) || !usSmsNumber(p.from.phone_number) || !Array.isArray(p.to) || p.to.length !== 1 || !object(p.to[0]) || !usSmsNumber(p.to[0].phone_number)) return null;
  const base = { eventId: data.id, messageId: p.id, occurredAt: data.occurred_at, profileId: p.messaging_profile_id, from: p.from.phone_number, to: p.to[0].phone_number };
  if (data.event_type === 'message.received' && p.direction === 'inbound') {
    const keyword = typeof p.text === 'string' ? p.text.trim().toUpperCase() : '';
    if (['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT'].includes(keyword)) return { ...base, kind: 'stop' };
    return keyword === 'HELP' || keyword === 'INFO' ? { ...base, kind: 'help' } : null;
  }
  if (p.direction !== 'outbound' || !['message.sent', 'message.finalized'].includes(String(data.event_type))) return null;
  const status = p.to[0].status === 'sending_failed' ? 'delivery_failed' : p.to[0].status;
  if (status !== 'sent' && status !== 'delivered' && status !== 'delivery_failed' && status !== 'delivery_unconfirmed') return null;
  if (data.event_type === 'message.sent' && status !== 'sent') return null;
  const first = Array.isArray(p.errors) && object(p.errors[0]) ? p.errors[0] : null;
  const errorCode = first && /^(?:[0-9]{1,8})$/u.test(String(first.code)) ? String(first.code) : null;
  return { ...base, kind: 'status', callbackUrl: typeof p.webhook_url === 'string' && p.webhook_url.length <= 2048 ? p.webhook_url : null, status, errorCode };
}
