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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/u;
const HASH = /^[0-9a-f]{64}$/u;

export type OwnEntryStatus = "active" | "cancelled" | "all";
export type OwnEntryType = "safe_drop" | "payout" | "all";

export interface OwnEntryLocation { readonly id: string; readonly name: string }
export interface OwnEntryCapabilities {
  readonly can_view_history: true;
  readonly can_correct: boolean;
  readonly can_cancel: boolean;
}
export interface OwnEntryProjection {
  readonly id: string;
  readonly entry_type: Exclude<OwnEntryType, "all">;
  readonly location: OwnEntryLocation;
  readonly status: Exclude<OwnEntryStatus, "all">;
  readonly original_saved_at: string;
  readonly correction_deadline_at: string;
  readonly business_date: string;
  readonly amount: { readonly currency: string; readonly minorUnits: string };
  readonly capabilities: OwnEntryCapabilities;
  readonly record: Readonly<Record<string, unknown>>;
}
export interface OwnEntryKeyset {
  readonly firstSavedAt: string;
  readonly kind: Exclude<OwnEntryType, "all">;
  readonly recordId: string;
}
export interface OwnEntryPage {
  readonly asOf: string;
  readonly authorityFence: string;
  readonly items: readonly OwnEntryProjection[];
  readonly hasMore: boolean;
  readonly nextKey: OwnEntryKeyset | null;
}
export interface OwnEntryRevision {
  readonly revision_number: number;
  readonly version: number;
  readonly committed_at: string;
  readonly transition: "created" | "corrected" | "cancelled";
  readonly entry: OwnEntryProjection;
}
export interface OwnEntryRevisionPage {
  readonly items: readonly OwnEntryRevision[];
  readonly nextRevisionNumber: number | null;
}

function id(value: string, label: string): void {
  if (!UUID.test(value)) throw new TypeError(`${label} must be a UUID.`);
}
function instant(value: string, label: string): void {
  if (!INSTANT.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${label} must be a UTC RFC 3339 instant.`);
  }
}
function limit(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new TypeError("limit must be an integer from 1 through 100.");
  }
}
async function json<T>(client: TenantClient, sql: string, parameters: readonly unknown[]): Promise<T> {
  const result = await client.query<{ result: T }>(sql, [...parameters]);
  const value = result.rows[0]?.result;
  if (value === undefined) throw new Error("Personal entry database capability returned no result.");
  return value;
}

export function listOwnEntries(pool: DatabasePool, input: {
  readonly sessionId: string;
  readonly status: OwnEntryStatus;
  readonly type: OwnEntryType;
  readonly limit: number;
  readonly continuation?: {
    readonly asOf: string;
    readonly authorityFence: string;
    readonly after: OwnEntryKeyset;
  };
}): Promise<OwnEntryPage> {
  id(input.sessionId, "sessionId"); limit(input.limit);
  if (!["active", "cancelled", "all"].includes(input.status) ||
      !["safe_drop", "payout", "all"].includes(input.type)) {
    throw new TypeError("Personal entry filters are invalid.");
  }
  if (input.continuation !== undefined) {
    instant(input.continuation.asOf, "continuation.asOf");
    if (!HASH.test(input.continuation.authorityFence)) throw new TypeError("Authority fence is invalid.");
    instant(input.continuation.after.firstSavedAt, "continuation.after.firstSavedAt");
    id(input.continuation.after.recordId, "continuation.after.recordId");
    if (!["safe_drop", "payout"].includes(input.continuation.after.kind)) {
      throw new TypeError("Continuation kind is invalid.");
    }
  }
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.list_own_entries($1,$2,$3,$4::timestamptz,$5,$6::timestamptz,$7,$8,$9) AS result",
    [input.sessionId, input.status, input.type,
      input.continuation?.asOf ?? null, input.continuation?.authorityFence ?? null,
      input.continuation?.after.firstSavedAt ?? null, input.continuation?.after.kind ?? null,
      input.continuation?.after.recordId ?? null, input.limit]
  ));
}

export interface MyReportDuty { readonly pos_report: boolean; readonly pnc_report: boolean }

/** Which report uploads the signed-in employee may make at this location right now. */
export function getMyReportDuty(pool: DatabasePool, input: {
  readonly sessionId: string; readonly locationId: string;
}): Promise<MyReportDuty> {
  id(input.sessionId, "sessionId"); id(input.locationId, "locationId");
  return withApplicationTransaction(pool, (client) => json<MyReportDuty>(client,
    "SELECT bm.get_my_report_duty($1,$2) AS result", [input.sessionId, input.locationId]
  ));
}

/** Status of a report upload the signed-in employee started (no file name or storage location). */
export function getMyReportEvidenceRecord(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string;
}): Promise<AuthorizedEvidenceRecord | null> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json<AuthorizedEvidenceRecord | null>(client,
    "SELECT bm.get_my_report_evidence_record($1,$2) AS result", [input.sessionId, input.evidenceId]
  )).then((record) => record === null ? null : { ...record, createdAt: new Date(String(record.createdAt)) });
}

/** Stored result of an upload-content command the employee made for their own report upload. */
export async function getMyReportContentReplay(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string; readonly idempotencyKey: string;
}): Promise<EvidenceContentReplay> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  const row = await withApplicationTransaction(pool, (client) => json<{
    status: "none" | "conflict" | "replay"; response?: Record<string, unknown>;
    objectVersion?: number; mediaType?: string; byteSize?: string; checksumSha256?: string;
    storageProvider?: string; storageKey?: string; providerObjectVersion?: string | null;
  } | null>(client, "SELECT bm.get_my_report_content_replay($1,$2,$3) AS result",
    [input.sessionId, input.evidenceId, input.idempotencyKey]));
  if (row === null || row.status === "conflict") return { status: "conflict" };
  if (row.status === "none") return { status: "none" };
  const response = row.response ?? {};
  const evidenceVersion = Number(response.evidence_version);
  const actualByteSize = Number(row.byteSize);
  if (!Number.isSafeInteger(evidenceVersion) || evidenceVersion < 2 ||
      !Number.isSafeInteger(actualByteSize) || row.objectVersion !== response.object_version ||
      !["application/pdf", "image/jpeg", "image/png", "text/csv"].includes(String(row.mediaType)) ||
      row.checksumSha256 === undefined || row.storageProvider === undefined ||
      row.storageKey === undefined) return { status: "conflict" };
  return {
    status: "replay", expectedEvidenceVersion: evidenceVersion - 1,
    objectVersion: Number(row.objectVersion),
    actualMediaType: row.mediaType as "application/pdf" | "image/jpeg" | "image/png" | "text/csv",
    actualByteSize, actualChecksumSha256: row.checksumSha256,
    storageProvider: row.storageProvider, storageKey: row.storageKey,
    providerObjectVersion: row.providerObjectVersion ?? null
  };
}

export function getOwnEntry(pool: DatabasePool, input: {
  readonly sessionId: string; readonly recordId: string;
}): Promise<OwnEntryProjection | null> {
  id(input.sessionId, "sessionId"); id(input.recordId, "recordId");
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.get_own_entry($1,$2) AS result", [input.sessionId, input.recordId]
  ));
}

export function listOwnEntryRevisions(pool: DatabasePool, input: {
  readonly sessionId: string; readonly recordId: string; readonly limit: number;
  readonly afterRevisionNumber?: number;
}): Promise<OwnEntryRevisionPage | null> {
  id(input.sessionId, "sessionId"); id(input.recordId, "recordId"); limit(input.limit);
  if (input.afterRevisionNumber !== undefined &&
      (!Number.isSafeInteger(input.afterRevisionNumber) || input.afterRevisionNumber < 1)) {
    throw new TypeError("afterRevisionNumber must be a positive integer.");
  }
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.list_own_entry_revisions($1,$2,$3,$4) AS result",
    [input.sessionId, input.recordId, input.afterRevisionNumber ?? null, input.limit]
  ));
}

export interface PersonalEntryEvidenceIntakeInput {
  readonly sessionId: string;
  readonly recordId: string;
  readonly originalFilename: string;
  readonly declaredMediaType: "application/pdf" | "image/jpeg" | "image/png" | "text/csv";
  readonly declaredByteSize: number;
  readonly declaredChecksumSha256: string;
  readonly purpose: "entry_attachment";
  readonly idempotencyKey: string;
}

function evidenceInput(input: PersonalEntryEvidenceIntakeInput): void {
  id(input.sessionId, "sessionId"); id(input.recordId, "recordId");
  if (!Number.isSafeInteger(input.declaredByteSize) || input.declaredByteSize < 1 ||
      input.declaredByteSize > 20 * 1024 * 1024 || !HASH.test(input.declaredChecksumSha256) ||
      input.purpose !== "entry_attachment") throw new TypeError("Personal evidence intake is invalid.");
}

export function startPersonalEntryEvidenceIntake(
  pool: DatabasePool, input: PersonalEntryEvidenceIntakeInput
): Promise<EvidenceIntakeResult> {
  evidenceInput(input);
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.start_personal_entry_evidence_intake($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [input.sessionId, input.recordId, input.originalFilename, input.declaredMediaType,
      input.declaredByteSize, input.declaredChecksumSha256, input.purpose, input.idempotencyKey]
  ));
}

export function getPersonalEntryEvidenceUploadContext(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string;
}): Promise<EvidenceUploadContext | null> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.get_personal_entry_evidence_upload_context($1,$2) AS result",
    [input.sessionId, input.evidenceId]
  ));
}

export function getPersonalEntryEvidenceContentReplay(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string; readonly idempotencyKey: string;
}): Promise<EvidenceContentReplay> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.get_personal_entry_evidence_content_replay($1,$2,$3) AS result",
    [input.sessionId, input.evidenceId, input.idempotencyKey]
  ));
}

export function commitPersonalEntryEvidenceContent(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string;
  readonly expectedEvidenceVersion: number; readonly objectVersion: number;
  readonly actualMediaType: "application/pdf" | "image/jpeg" | "image/png" | "text/csv";
  readonly actualByteSize: number; readonly actualChecksumSha256: string;
  readonly storageProvider: string; readonly storageKey: string;
  readonly providerObjectVersion?: string; readonly idempotencyKey: string;
}): Promise<EvidenceCommitResult> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  if (!Number.isSafeInteger(input.expectedEvidenceVersion) || input.expectedEvidenceVersion < 1 ||
      !Number.isSafeInteger(input.objectVersion) || input.objectVersion < 1 ||
      !Number.isSafeInteger(input.actualByteSize) || input.actualByteSize < 1 ||
      input.actualByteSize > 20 * 1024 * 1024 || !HASH.test(input.actualChecksumSha256)) {
    throw new TypeError("Personal evidence content is invalid.");
  }
  return withApplicationTransaction(pool, (client) => json(client,
    `SELECT bm.commit_personal_entry_evidence_content(
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
     ) AS result`,
    [input.sessionId, input.evidenceId, input.expectedEvidenceVersion, input.objectVersion,
      input.actualMediaType, input.actualByteSize, input.actualChecksumSha256,
      input.storageProvider, input.storageKey, input.providerObjectVersion ?? null,
      input.idempotencyKey]
  ));
}

export function getPersonalEntryEvidenceRecord(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string;
}): Promise<AuthorizedEvidenceRecord | null> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json<AuthorizedEvidenceRecord | null>(client,
    "SELECT bm.get_personal_entry_evidence_record($1,$2) AS result",
    [input.sessionId, input.evidenceId]
  )).then((record) => record === null ? null : {
    ...record, createdAt: new Date(String(record.createdAt))
  });
}

export function recordPersonalEntryEvidenceReconciliationMarker(pool: DatabasePool, input: {
  readonly sessionId: string; readonly evidenceId: string; readonly objectVersion: number;
  readonly storageProvider: string; readonly storageKey: string;
  readonly observedByteSize: number; readonly observedChecksumSha256: string;
  readonly providerObjectVersion?: string; readonly idempotencyKey: string;
}): Promise<EvidenceReconciliationMarkerResult> {
  id(input.sessionId, "sessionId"); id(input.evidenceId, "evidenceId");
  if (!Number.isSafeInteger(input.objectVersion) || input.objectVersion < 1 ||
      !Number.isSafeInteger(input.observedByteSize) || input.observedByteSize < 1 ||
      input.observedByteSize > 20 * 1024 * 1024 || !HASH.test(input.observedChecksumSha256)) {
    throw new TypeError("Personal evidence reconciliation marker is invalid.");
  }
  return withApplicationTransaction(pool, (client) => json(client,
    `SELECT bm.record_personal_entry_evidence_reconciliation_marker(
       $1,$2,$3,$4,$5,$6,$7,$8,$9
     ) AS result`,
    [input.sessionId, input.evidenceId, input.objectVersion, input.storageProvider,
      input.storageKey, input.observedByteSize, input.observedChecksumSha256,
      input.providerObjectVersion ?? null, input.idempotencyKey]
  ));
}

export function personalEntryEvidenceChangeAllowed(pool: DatabasePool, input: {
  readonly sessionId: string; readonly recordId: string; readonly evidenceIds: readonly string[];
}): Promise<boolean> {
  id(input.sessionId, "sessionId"); id(input.recordId, "recordId");
  if (input.evidenceIds.length > 20) throw new TypeError("evidenceIds exceeds 20 entries.");
  for (const evidenceId of input.evidenceIds) id(evidenceId, "evidenceId");
  return withApplicationTransaction(pool, (client) => json(client,
    "SELECT bm.personal_entry_evidence_change_allowed($1,$2,$3::uuid[]) AS result",
    [input.sessionId, input.recordId, [...input.evidenceIds]]
  ));
}
