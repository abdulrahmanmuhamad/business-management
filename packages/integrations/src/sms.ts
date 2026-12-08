/**
 * LIC-02 transport foundation only. Nothing imports this into a runtime or enables external sends.
 * The caller must derive all recipient gates from current server-side authority and stored verification/consent;
 * never pass client-supplied booleans as permission to send. Delivery callbacks remain a separate required step.
 */
export interface SmsEnvelope {
  readonly to: string; readonly body: string;
  readonly phoneVerified: boolean; readonly optedIn: boolean; readonly currentlyAuthorized: boolean;
  readonly optedOut: boolean;
  /** Opaque local delivery UUID for callback correlation; not an idempotency key. */
  readonly deliveryId?: string;
  readonly signal?: AbortSignal;
}
export type SmsOutcome = { readonly status: 'accepted'; readonly messageSid: string }
  | { readonly status: 'disabled' | 'suppressed' | 'opted_out' | 'unconfigured' | 'refused' | 'retryable' | 'unknown' };
export interface SmsTransport { send(envelope: SmsEnvelope): Promise<SmsOutcome> }
export type SmsFetch = (url: string, init: RequestInit) => Promise<Response>;
export interface TwilioSmsConfig {
  readonly enabled?: boolean;
  readonly accountSid?: string; readonly apiKeySid?: string; readonly apiKeySecret?: string;
  readonly messagingServiceSid?: string; readonly statusCallbackUrl?: string;
  /** Product ceiling: 1–3,600 seconds. This expires queued messages, not application reminders. */
  readonly validityPeriodSeconds?: number;
  /** 1–10,000 ms; provider outcome after a timeout is unknown. */
  readonly timeoutMs?: number;
}
const sid = (prefix: string, value: unknown): value is string => typeof value === 'string' && new RegExp(`^${prefix}[0-9a-fA-F]{32}$`, 'u').test(value);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const e164 = /^\+[1-9][0-9]{1,14}$/u;
function callbackUrl(configured: unknown, deliveryId?: string): string | null {
  if (typeof configured !== 'string' || configured.length > 2048) return null;
  try {
    const url = new URL(configured);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.searchParams.has('delivery_id')) return null;
    if (deliveryId !== undefined) { if (!uuid.test(deliveryId)) return null; url.searchParams.set('delivery_id', deliveryId); }
    return url.toString();
  } catch { return null; }
}
const integer = (value: unknown, maximum: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= maximum;
/** Provider bodies may contain message text and phone numbers. Bound them and never return or log them. */
async function providerBody(response: Response, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  if (response.body === null) return null;
  const reader = response.body.getReader(); let size = 0;
  const chunks: Uint8Array[] = [];
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > 32 * 1024) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; } finally { signal.removeEventListener('abort', abort); reader.releaseLock(); }
}

/** Fixed-host Twilio Messaging Service transport, inactive unless explicitly enabled by the eventual worker. */
export function createTwilioSmsTransport(config: TwilioSmsConfig = {}, send: SmsFetch = fetch): SmsTransport {
  // Copy configuration so later mutation of an environment/config object cannot change a constructed transport.
  const enabled = config.enabled === true, accountSid = config.accountSid, apiKeySid = config.apiKeySid, secret = config.apiKeySecret;
  const serviceSid = config.messagingServiceSid, callback = config.statusCallbackUrl;
  const validity = config.validityPeriodSeconds ?? 3600, timeout = config.timeoutMs ?? 5000;
  return {
    async send(envelope) {
      if (!enabled) return { status: 'disabled' };
      if (envelope.optedOut === true) return { status: 'opted_out' };
      if (envelope.phoneVerified !== true || envelope.optedIn !== true || envelope.currentlyAuthorized !== true || envelope.optedOut !== false || envelope.signal?.aborted) return { status: 'suppressed' };
      if (envelope.deliveryId !== undefined && !uuid.test(envelope.deliveryId)) return { status: 'refused' };
      const statusCallback = callbackUrl(callback, envelope.deliveryId);
      if (!sid('AC', accountSid) || !sid('SK', apiKeySid) || !sid('MG', serviceSid) || typeof secret !== 'string' || !/^[\x21-\x7e]{1,256}$/u.test(secret)
        || statusCallback === null || !integer(validity, 3600) || !integer(timeout, 10_000)) return { status: 'unconfigured' };
      if (typeof envelope.to !== 'string' || !e164.test(envelope.to) || typeof envelope.body !== 'string' || envelope.body.trim().length === 0 || envelope.body.length > 1600
        || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(envelope.body)) return { status: 'refused' };
      const params = new URLSearchParams({ MessagingServiceSid: serviceSid, To: envelope.to, Body: envelope.body,
        StatusCallback: statusCallback, ValidityPeriod: String(validity) });
      try {
        const signal = envelope.signal === undefined ? AbortSignal.timeout(timeout) : AbortSignal.any([envelope.signal, AbortSignal.timeout(timeout)]);
        const response = await send(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
          method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
          headers: { authorization: `Basic ${Buffer.from(`${apiKeySid}:${secret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: params.toString()
        });
        if (response.status === 401 || response.status === 403) { await response.body?.cancel(); return { status: 'unconfigured' }; }
        // Twilio documents HTTP 429 as not processed and safe to retry after backoff. This adapter never retries.
        if (response.status === 429) { await response.body?.cancel(); return { status: 'retryable' }; }
        if (response.status >= 400 && response.status < 500) {
          const body = await providerBody(response, signal);
          return { status: body?.code === 21610 ? 'opted_out' : body?.code === 20429 ? 'retryable' : 'refused' };
        }
        if (response.status !== 201) { await response.body?.cancel(); return { status: 'unknown' }; }
        const body = await providerBody(response, signal);
        if (body === null || !sid('SM', body.sid) || body.account_sid !== accountSid || body.messaging_service_sid !== serviceSid || body.to !== envelope.to
          || body.direction !== 'outbound-api') return { status: 'unknown' };
        if (body.error_code === 21610 && ['failed', 'undelivered'].includes(String(body.status))) return { status: 'opted_out' };
        if (body.error_code !== null || !['accepted', 'queued', 'sending', 'sent', 'delivered'].includes(String(body.status))) return { status: 'unknown' };
        // Provider acceptance is not delivery or reading. Only the minimal reconciliation identifier leaves here.
        return { status: 'accepted', messageSid: body.sid };
      } catch {
        // Headers/body may have reached the provider. A timeout, redirect or malformed success is not a safe retry.
        return { status: 'unknown' };
      }
    }
  };
}
