import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type SharpType from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabasePool } from '@bm/database';
import type { NotificationOutcome, NotificationTransport, PrivateObjectStorage } from '@bm/integrations';
import { licenseReminderMessage, processOneLicenseReading, processOneLicenseReminderDelivery } from '../../apps/worker/src/license-work.js';
import { validJpegBytes } from '../fixtures/evidence-formats.js';

const db = vi.hoisted(() => ({ claim: vi.fn(), authorizeRead: vi.fn(), settle: vi.fn(), claimDelivery: vi.fn(), authorize: vi.fn(), settleDelivery: vi.fn() }));
vi.mock('@bm/database', () => ({ claimLicenseReading: db.claim, authorizeLicenseReading: db.authorizeRead, settleLicenseReading: db.settle,
  claimLicenseReminderDelivery: db.claimDelivery, authorizeLicenseReminderDelivery: db.authorize, settleLicenseReminderDelivery: db.settleDelivery }));
const pool = {} as DatabasePool;
const sharp = createRequire(new URL('../../apps/worker/package.json', import.meta.url))('sharp') as typeof SharpType;
const tenant = '10000000-0000-4000-8000-000000000001', object = '10000000-0000-4000-8000-000000000002';
const original = () => ({ object_id: object, storage_key: `tenants/${tenant}/evidence/${object}/versions/1/original`, provider_object_version: null,
  byte_size: String(validJpegBytes.byteLength), sha256: createHash('sha256').update(validJpegBytes).digest('hex'), media_type: 'image/jpeg', name: 'Synthetic license.jpg' });
const claimed = () => ({ status: 'claimed', id: '10000000-0000-4000-8000-000000000003', license_id: '10000000-0000-4000-8000-000000000004', token: 'token', tenant_id: tenant, document: original() });
const reading = { ok: true, problem: null, fields: { name: 'Permit', number: '0001', issuer: null, issue_date: null, effective_date: null, expiry_date: null,
  no_expiration: null, licensed_business: null, address: null, notes: null } } as const;
function storage(bytes: Uint8Array = validJpegBytes): PrivateObjectStorage {
  return { put: vi.fn(), open: vi.fn(async () => ({ byteSize: BigInt(bytes.byteLength), sha256: createHash('sha256').update(bytes).digest('hex'),
    mediaType: 'image/jpeg', body: (async function* () { yield bytes; })() })) };
}
const delivery = () => ({ status: 'claimed', id: '10000000-0000-4000-8000-000000000003', token: 'token', channel: 'email', email: 'synthetic@example.invalid', subscription: null,
  license_id: '10000000-0000-4000-8000-000000000004', location_id: '10000000-0000-4000-8000-000000000005', location_name: 'Synthetic station', license_name: 'Permit', expiry_date: '2027-01-01', days_before: 15 });

describe('private license reading work', () => {
  beforeEach(() => {
    Object.values(db).forEach((mock) => mock.mockReset()); db.claim.mockResolvedValue(claimed()); db.settle.mockResolvedValue({ status: 'read' });
    db.authorizeRead.mockResolvedValue(claimed());
  });
  it('reads a validated original only after current authority is rechecked', async () => {
    const read = vi.fn(async () => reading); const store = storage();
    expect(await processOneLicenseReading(pool, { read }, store)).toEqual({ status: 'succeeded' });
    expect(store.open).toHaveBeenCalledWith({ tenantId: tenant, evidenceId: object, objectVersion: 1, key: original().storage_key });
    expect(db.authorizeRead).toHaveBeenCalledWith(pool, { id: claimed().id, token: 'token' });
    expect(read).toHaveBeenCalledWith({ bytes: Buffer.from(validJpegBytes), mediaType: 'image/jpeg' }, expect.any(AbortSignal));
    expect(db.settle).toHaveBeenCalledWith(pool, { id: claimed().id, token: 'token', reading });
  });
  it('does no storage/provider work without a claim', async () => {
    db.claim.mockResolvedValue({ status: 'idle' }); const read = vi.fn(), store = storage();
    expect(await processOneLicenseReading(pool, { read }, store)).toEqual({ status: 'idle' });
    expect(store.open).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
  });
  it('fully checks an original WebP before sending it to the reader', async () => {
    const bytes = await sharp(validJpegBytes).webp().toBuffer();
    db.claim.mockResolvedValue({ ...claimed(), document: { ...original(), name: 'Permit.webp', media_type: 'image/webp',
      byte_size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } });
    const read = vi.fn(async () => reading);
    expect(await processOneLicenseReading(pool, { read }, storage(bytes))).toEqual({ status: 'succeeded' });
    expect(read).toHaveBeenCalledWith({ bytes, mediaType: 'image/webp' }, expect.any(AbortSignal));
  });
  it('suppresses external reading after scope is revoked while bytes are being checked', async () => {
    db.authorizeRead.mockResolvedValue({ status: 'suppressed' }); const read = vi.fn();
    expect(await processOneLicenseReading(pool, { read }, storage())).toEqual({ status: 'suppressed' });
    expect(read).not.toHaveBeenCalled(); expect(db.settle).not.toHaveBeenCalled();
  });
  it('reports a stale or failed settlement without claiming the suggestion was saved', async () => {
    const read = vi.fn(async () => reading);
    db.settle.mockResolvedValueOnce({ status: 'stale' });
    expect(await processOneLicenseReading(pool, { read }, storage())).toEqual({ status: 'suppressed' });
    db.settle.mockResolvedValueOnce({ status: 'failed' });
    expect(await processOneLicenseReading(pool, { read }, storage())).toEqual({ status: 'failed' });
  });
  it('never reads a cross-tenant object key or mismatched original size/hash/format', async () => {
    for (const change of [{ storage_key: original().storage_key.replace(tenant, '10000000-0000-4000-8000-000000000099') },
      { byte_size: String(validJpegBytes.byteLength + 1) }, { sha256: '0'.repeat(64) }, { media_type: 'application/pdf' }, { media_type: 'text/plain' }]) {
      db.claim.mockResolvedValue({ ...claimed(), document: { ...original(), ...change } }); const read = vi.fn();
      expect(await processOneLicenseReading(pool, { read }, storage())).toEqual({ status: 'retryable' });
      expect(read).not.toHaveBeenCalled();
      expect(db.settle).toHaveBeenLastCalledWith(pool, { id: claimed().id, token: 'token', reading: { ok: false, problem: 'unreadable', fields: null } });
    }
  });
  it('does not send malformed images even when the stored hash matches', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    db.claim.mockResolvedValue({ ...claimed(), document: { ...original(), byte_size: '3', sha256: createHash('sha256').update(bytes).digest('hex') } });
    const read = vi.fn(); expect(await processOneLicenseReading(pool, { read }, storage(bytes))).toEqual({ status: 'retryable' });
    expect(read).not.toHaveBeenCalled();
  });
  it('persists only a fixed failure when a provider throws private diagnostics', async () => {
    const read = vi.fn(async () => { throw Error('private original content'); });
    expect(await processOneLicenseReading(pool, { read }, storage())).toEqual({ status: 'retryable' });
    expect(JSON.stringify(db.settle.mock.calls)).not.toContain('private original content');
  });
});

describe('independent license reminder deliveries', () => {
  beforeEach(() => {
    Object.values(db).forEach((mock) => mock.mockReset()); db.claimDelivery.mockResolvedValue(delivery());
    db.authorize.mockResolvedValue(delivery()); db.settleDelivery.mockResolvedValue(true);
  });
  function transport(outcome: NotificationOutcome = 'accepted') { return { send: vi.fn(async () => outcome) } satisfies NotificationTransport; }
  it('uses the reauthorized destination and stable provider idempotency id', async () => {
    db.authorize.mockResolvedValue({ ...delivery(), email: 'updated@example.invalid' }); const send = transport();
    expect(await processOneLicenseReminderDelivery(pool, send, 'https://example.invalid')).toEqual({ status: 'accepted' });
    expect(send.send).toHaveBeenCalledWith(expect.objectContaining({ id: delivery().id, email: 'updated@example.invalid', channel: 'email',
      message: expect.objectContaining({ text: expect.stringContaining('/documents/licenses?location=') }) }));
    expect(db.settleDelivery).toHaveBeenCalledWith(pool, { id: delivery().id, token: 'token', outcome: 'accepted' });
  });
  it('suppresses a revoked, superseded or deselected delivery without contacting a provider', async () => {
    db.authorize.mockResolvedValue({ status: 'suppressed' }); const send = transport();
    expect(await processOneLicenseReminderDelivery(pool, send)).toEqual({ status: 'suppressed' });
    expect(send.send).not.toHaveBeenCalled(); expect(db.settleDelivery).not.toHaveBeenCalled();
  });
  it('records an ambiguous timeout as unknown rather than blindly retrying the send', async () => {
    const send = { send: vi.fn(async () => { throw Error('possible send'); }) };
    expect(await processOneLicenseReminderDelivery(pool, send)).toEqual({ status: 'unknown' });
    expect(send.send).toHaveBeenCalledTimes(1);
    expect(db.settleDelivery).toHaveBeenCalledWith(pool, { id: delivery().id, token: 'token', outcome: 'unknown' });
  });
  it('sends push without private message payload and keeps provider failure channel-specific', async () => {
    const subscription = { endpoint: 'https://push.example.invalid', keys: { p256dh: 'synthetic', auth: 'synthetic' } };
    db.authorize.mockResolvedValue({ ...delivery(), channel: 'push', email: null, subscription }); const send = transport('retryable');
    expect(await processOneLicenseReminderDelivery(pool, send)).toEqual({ status: 'retryable' });
    expect(send.send).toHaveBeenCalledWith({ id: delivery().id, channel: 'push', email: null, subscription });
  });
  it('keeps renewal instructions, license numbers and document attachments out of external mail', () => {
    const message = licenseReminderMessage({ ...delivery(), license_name: '<Permit & Safety>' }, 'https://example.invalid');
    expect(message.html).toContain('&lt;Permit &amp; Safety&gt;');
    expect(message.text).toContain('2027-01-01');
    expect(message.text).not.toContain('number'); expect(message).not.toHaveProperty('attachments');
    expect(licenseReminderMessage(delivery(), 'javascript:alert(1)').html).not.toContain('<a');
  });
});
