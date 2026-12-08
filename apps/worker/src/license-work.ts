import {
  authorizeLicenseReading, authorizeLicenseReminderDelivery, claimLicenseReading, claimLicenseReminderDelivery,
  settleLicenseReading, settleLicenseReminderDelivery, type DatabasePool
} from '@bm/database';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { EvidenceContentInspector, validatePrivateEvidenceObjectKey, type NotificationOutcome, type NotificationTransport, type PrivateObjectStorage } from '@bm/integrations';
import type { LicenseReader } from './license-reader.js';

/** One authoritative private document, one detached bounded reading, and suggestions only until a user confirms. */
export async function processOneLicenseReading(pool: DatabasePool, reader: LicenseReader, storage: PrivateObjectStorage) {
  const claim = await claimLicenseReading(pool);
  if (claim.status !== 'claimed') return { status: 'idle' as const };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 80_000);
  try {
    const source = claim.document;
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(source.media_type)) throw Error('LICENSE_SOURCE_FORMAT');
    const size = BigInt(source.byte_size);
    if (size <= 0n || size > 20n * 1024n * 1024n) throw Error('LICENSE_SOURCE_SIZE');
    const identity = { tenantId: claim.tenant_id, evidenceId: source.object_id, objectVersion: 1 };
    const opened = await storage.open({ ...identity, key: validatePrivateEvidenceObjectKey(source.storage_key, identity),
      ...(source.provider_object_version === null ? {} : { providerObjectVersion: source.provider_object_version }) });
    controller.signal.throwIfAborted();
    const inspector = source.media_type === 'image/webp' ? null : new EvidenceContentInspector({ filename: source.name,
      mediaType: source.media_type as 'application/pdf' | 'image/jpeg' | 'image/png', byteSize: Number(size), sha256: source.sha256, purpose: 'entry_attachment' });
    const chunks: Buffer[] = [];
    const digest = createHash('sha256'); let received = 0n;
    for await (const chunk of opened.body) {
      controller.signal.throwIfAborted(); received += BigInt(chunk.byteLength);
      if (received > size || received > 20n * 1024n * 1024n) throw Error('LICENSE_SOURCE_SIZE');
      digest.update(chunk); inspector?.observe(chunk); chunks.push(Buffer.from(chunk));
    }
    if (received !== size || digest.digest('hex') !== source.sha256) throw Error('LICENSE_SOURCE_INTEGRITY');
    const bytes = Buffer.concat(chunks);
    if (inspector !== null) {
      const result = await inspector.finalize();
      if (result.status !== 'clean' || result.actualMediaType !== source.media_type) throw Error('LICENSE_SOURCE_INTEGRITY');
    } else {
      // General document uploads also accept WebP. Verify its signature and fully decode under the same pixel
      // ceiling as the reader; a plausible header alone cannot authorize sending malformed source bytes.
      if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length) throw Error('LICENSE_SOURCE_FORMAT');
      const image = sharp(bytes, { limitInputPixels: 16_000_000 });
      const metadata = await image.metadata();
      if (metadata.format !== 'webp' || (metadata.pages ?? 1) !== 1) throw Error('LICENSE_SOURCE_FORMAT');
      await image.raw().toBuffer();
    }
    const current = await authorizeLicenseReading(pool, { id: claim.id, token: claim.token });
    if (current.status !== 'claimed') return { status: 'suppressed' as const };
    const reading = await reader.read({ bytes, mediaType: source.media_type }, controller.signal);
    const settled = await settleLicenseReading(pool, { id: claim.id, token: claim.token, reading });
    return { status: settled.status === 'read' ? 'succeeded' as const : settled.status === 'stale' ? 'suppressed' as const : settled.status === 'failed' ? 'failed' as const : 'retryable' as const };
  } catch {
    // Provider errors may include private source values. Persist only a fixed failure, never the exception or document.
    const settled = await settleLicenseReading(pool, { id: claim.id, token: claim.token, reading: { ok: false, problem: 'unreadable', fields: null } });
    return { status: settled.status === 'failed' ? 'failed' as const : settled.status === 'stale' ? 'suppressed' as const : 'retryable' as const };
  } finally {
    clearTimeout(timer); controller.abort();
  }
}

const escaped = (value: string) => value.replace(/[&<>"']/gu, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ?? character);
export function licenseReminderMessage(content: {
  readonly location_name: string; readonly license_name: string; readonly expiry_date: string;
  readonly location_id: string; readonly license_id: string;
}, origin: string) {
  const intro = `${content.location_name}: ${content.license_name} expires on ${content.expiry_date}.`;
  // Only a configured https origin can enter an email. No URL printed on a license is followed or included.
  const base = /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/u.test(origin) ? origin : '';
  const path = `/documents/licenses?location=${encodeURIComponent(content.location_id)}&license=${encodeURIComponent(content.license_id)}`;
  const link = base ? `${base}${path}` : '';
  const action = 'Sign in to review the license and renewal approach.';
  return { subject: 'License renewal reminder', text: [intro, '', action, ...(link ? [link] : [])].join('\n'),
    html: `<p>${escaped(intro)}</p><p>${link ? `<a href="${escaped(link)}">${escaped(action)}</a>` : escaped(action)}</p>` };
}

/** Email and push are separate queue rows, so failure of one channel cannot consume the other. */
export async function processOneLicenseReminderDelivery(pool: DatabasePool, transport: NotificationTransport, origin = '') {
  const claim = await claimLicenseReminderDelivery(pool);
  if (claim.status !== 'claimed') return claim;
  // Re-read recipient, document visibility, current license revision, preferences and address just before send.
  const final = await authorizeLicenseReminderDelivery(pool, { id: claim.id, token: claim.token });
  if (final.status !== 'claimed') return final;
  let outcome: NotificationOutcome;
  try {
    outcome = await transport.send({ id: final.id, channel: final.channel, email: final.email, subscription: final.subscription,
      ...(final.channel === 'email' ? { message: licenseReminderMessage(final, origin) } : {}) });
  } catch { outcome = 'unknown'; }
  await settleLicenseReminderDelivery(pool, { id: final.id, token: final.token, outcome });
  return { status: outcome };
}
