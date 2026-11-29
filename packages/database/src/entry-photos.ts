import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";
import type {
  AuthorizedEvidenceRecord,
  EvidenceCommitResult,
  EvidenceContentReplay,
  EvidenceIntakeResult,
  EvidenceReconciliationMarkerResult,
  EvidenceUploadContext
} from "./evidence.js";

// Photo with a Safe Drop or Payout (migration 123): uploaded before the entry is saved, bound to the
// person who started it, then attached when the entry is saved.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;
const MAX_BYTES = 20 * 1024 * 1024;

export type EntryPhotoMediaType = "application/pdf" | "image/jpeg" | "image/png";
export const ENTRY_PHOTO_MEDIA_TYPES: readonly EntryPhotoMediaType[] = ["image/jpeg", "image/png", "application/pdf"];

export interface EntryPhotoRule {
  readonly location_id: string;
  readonly required: boolean;
  readonly version: number;
  readonly can_edit: boolean;
}

function id(value: string, label: string): void {
  if (!UUID.test(value)) throw new TypeError(`${label} must be a UUID.`);
}

async function json<T>(client: TenantClient, sql: string, parameters: readonly unknown[]): Promise<T> {
  const result = await client.query<{ result: T }>(sql, [...parameters]);
  const value = result.rows[0]?.result;
  if (value === undefined) throw new Error("Entry photo database capability returned no result.");
  return value;
}

export function startEntryPhotoIntake(pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string; readonly originalFilename: string;
  readonly declaredMediaType: EntryPhotoMediaType; readonly declaredByteSize: number;
  readonly declaredChecksumSha256: string; readonly idempotencyKey: string;
}): Promise<EvidenceIntakeResult> {
  id(input.sessionId, "sessionId"); id(input.locationId, "locationId");
  if (!ENTRY_PHOTO_MEDIA_TYPES.includes(input.declaredMediaType) || !Number.isSafeInteger(input.declaredByteSize) ||
      input.declaredByteSize < 1 || input.declaredByteSize > MAX_BYTES || !HASH.test(input.declaredChecksumSha256)) {
    throw new TypeError("Entry photo intake is invalid.");
  }
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.start_entry_photo_intake($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, input.locationId, input.originalFilename, input.declaredMediaType,
      input.declaredByteSize, input.declaredChecksumSha256, input.idempotencyKey]
  ));
}

export function getEntryPhotoUploadContext(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string;
}): Promise<EvidenceUploadContext | null> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.get_entry_photo_upload_context($1,$2) AS result", [input.sessionId, input.evidenceId]));
}

export function getEntryPhotoContentReplay(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string; readonly idempotencyKey: string;
}): Promise<EvidenceContentReplay> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.get_entry_photo_content_replay($1,$2,$3) AS result",
    [input.sessionId, input.evidenceId, input.idempotencyKey]));
}

export function commitEntryPhotoContent(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string;
  readonly expectedEvidenceVersion: number; readonly objectVersion: number;
  readonly actualMediaType: string; readonly actualByteSize: number; readonly actualChecksumSha256: string;
  readonly storageProvider: string; readonly storageKey: string;
  readonly providerObjectVersion?: string; readonly idempotencyKey: string;
}): Promise<EvidenceCommitResult> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  if (!Number.isSafeInteger(input.expectedEvidenceVersion) || input.expectedEvidenceVersion < 1 ||
      !Number.isSafeInteger(input.objectVersion) || input.objectVersion < 1 ||
      !Number.isSafeInteger(input.actualByteSize) || input.actualByteSize < 1 ||
      input.actualByteSize > MAX_BYTES || !HASH.test(input.actualChecksumSha256)) {
    throw new TypeError("Entry photo content is invalid.");
  }
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.commit_entry_photo_content($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result",
    [input.sessionId, input.evidenceId, input.expectedEvidenceVersion, input.objectVersion,
      input.actualMediaType, input.actualByteSize, input.actualChecksumSha256,
      input.storageProvider, input.storageKey, input.providerObjectVersion ?? null, input.idempotencyKey]));
}

export function recordEntryPhotoReconciliationMarker(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string; readonly objectVersion: number;
  readonly storageProvider: string; readonly storageKey: string;
  readonly observedByteSize: number; readonly observedChecksumSha256: string;
  readonly providerObjectVersion?: string; readonly idempotencyKey: string;
}): Promise<EvidenceReconciliationMarkerResult> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  if (!Number.isSafeInteger(input.objectVersion) || input.objectVersion < 1 ||
      !Number.isSafeInteger(input.observedByteSize) || input.observedByteSize < 1 ||
      input.observedByteSize > MAX_BYTES || !HASH.test(input.observedChecksumSha256)) {
    throw new TypeError("Entry photo reconciliation marker is invalid.");
  }
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.record_entry_photo_reconciliation_marker($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result",
    [input.sessionId, input.evidenceId, input.objectVersion, input.storageProvider, input.storageKey,
      input.observedByteSize, input.observedChecksumSha256, input.providerObjectVersion ?? null, input.idempotencyKey]));
}

export function getEntryPhotoRecord(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string;
}): Promise<AuthorizedEvidenceRecord | null> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json<AuthorizedEvidenceRecord | null>(client,
    "SELECT bm.get_entry_photo_record($1,$2) AS result", [input.sessionId, input.evidenceId]
  )).then((record) => record === null ? null : { ...record, createdAt: new Date(String(record.createdAt)) });
}

/**
 * Post-#227 audit F01 (migration 207): the one payroll and fuel cost/review rule for a signed-in session. The web
 * evidence loader applies it after every path, including the generic fallback, so no path serves a restricted photo.
 */
export function photoSensitivityAllows(pool: DatabasePool, input: { readonly sessionId: string; readonly evidenceId: string }): Promise<boolean> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: boolean }>("SELECT bm.photo_sensitivity_allows_session($1,$2) AS result", [input.sessionId, input.evidenceId]);
    return result.rows[0]?.result === true;
  });
}

async function rule(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<EntryPhotoRule> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: EntryPhotoRule | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Entry photo rule unavailable.");
    return row;
  });
}

/** Any active member may read whether a photo is required at the location; only owners and partners can change it. */
export function getEntryPhotoRule(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  id(input.sessionId, "sessionId"); id(input.locationId, "locationId");
  return rule(pool, "SELECT bm.get_entry_photo_rule($1,$2) AS result", [input.sessionId, input.locationId]);
}

export function setEntryPhotoRule(pool: DatabasePool, input: {
  sessionId: string; locationId: string; required: boolean; expectedVersion: number;
}) {
  id(input.sessionId, "sessionId"); id(input.locationId, "locationId");
  return rule(pool, "SELECT bm.set_entry_photo_rule($1,$2,$3,$4) AS result",
    [input.sessionId, input.locationId, input.required, input.expectedVersion]);
}
