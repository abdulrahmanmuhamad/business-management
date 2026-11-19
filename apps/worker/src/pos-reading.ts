import { createHash } from 'node:crypto';
import { claimPosReading, failPosReading, settlePosReading, type DatabasePool } from '@bm/database';
import { validatePrivateEvidenceObjectKey, type PrivateObjectStorage } from '@bm/integrations';
import type { PosPhoto, PosReader } from './pos-ai-reader.js';

/**
 * One POS report: claim it, read its photos from private storage (checked against their size and checksum), let
 * the reader transcribe them and settle the result. A reader failure is recorded as a failed try; after the third
 * the report shows as not read and a manager types the numbers.
 */
export async function processOnePosReading(pool: DatabasePool, reader: PosReader, storage: PrivateObjectStorage, log: (message: string, detail: Record<string, unknown>) => void = (m, d) => console.warn(m, d)) {
  const claim = await claimPosReading(pool, 90);
  if (claim.status !== 'claimed') return { status: 'idle' as const };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 80_000);
  try {
    if (claim.photos.length === 0) throw Error('POS report has no photos.');
    const photos: PosPhoto[] = [];
    for (const photo of claim.photos) {
      const identity = { tenantId: claim.tenant_id, evidenceId: photo.evidence_id, objectVersion: photo.evidence_version };
      const object = await storage.open({ ...identity, key: validatePrivateEvidenceObjectKey(photo.storage_key, identity),
        ...(photo.provider_object_version === null ? {} : { providerObjectVersion: photo.provider_object_version }) });
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of object.body) {
        size += chunk.byteLength;
        if (size > 20 * 1024 * 1024) throw Error('POS photo size exceeded.');
        chunks.push(Buffer.from(chunk)); controller.signal.throwIfAborted();
      }
      const bytes = Buffer.concat(chunks);
      if (BigInt(size) !== BigInt(photo.byte_size) || createHash('sha256').update(bytes).digest('hex') !== photo.checksum_sha256) throw Error('POS photo integrity mismatch.');
      photos.push({ bytes, mediaType: photo.media_type });
    }
    const reading = await reader.read(claim.kind, photos, claim.fuel_names, controller.signal);
    await settlePosReading(pool, claim.doc_id, claim.token, reading);
    return { status: 'succeeded' as const };
  } catch (error) {
    // Never log the key, the photos or the reading; only why this try failed.
    log('BM worker POS reading failed', { reason: error instanceof Error ? error.message.slice(0, 120) : 'unknown' });
    await failPosReading(pool, claim.doc_id, claim.token);
    return { status: 'retryable' as const };
  } finally {
    clearTimeout(timer); controller.abort();
  }
}
