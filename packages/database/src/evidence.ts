import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction, withPolicyTransaction } from "./pool.js";

const sha256Pattern = /^[a-f0-9]{64}$/u;

export interface EvidenceActorContext {
  readonly tenantId: string;
  readonly actorId: string;
  readonly supportGrantId?: string;
}

export interface StartEvidenceIntakeInput extends EvidenceActorContext {
  readonly locationId: string;
  readonly originalFilename: string;
  readonly declaredMediaType: "application/pdf" | "image/jpeg" | "image/png" | "text/csv";
  readonly declaredByteSize: number;
  readonly declaredChecksumSha256: string;
  readonly purpose: "entry_attachment" | "pos_report" | "pnc_report";
  readonly idempotencyKey: string;
}

export interface EvidenceIntakeResult {
  readonly id: string;
  readonly version: number;
  readonly state: "awaiting_content";
}

interface EvidenceUploadContextBase {
  readonly metadataVersion: number;
  readonly purpose: "entry_attachment" | "pos_report" | "pnc_report";
  readonly originalFilename: string;
  readonly declaredMediaType: "application/pdf" | "image/jpeg" | "image/png" | "text/csv";
  readonly declaredByteSize: number;
  readonly declaredChecksumSha256: string;
}

/**
 * Create-authorized preparation data for the BM-008 content command. A
 * content-bearing result is replay-only: it never advertises a next version.
 */
export type EvidenceUploadContext = EvidenceUploadContextBase & (
  | {
    readonly currentObjectVersion: null;
    readonly nextObjectVersion: 1;
  }
  | {
    readonly currentObjectVersion: number;
    readonly nextObjectVersion: null;
  }
);

/**
 * The session ID comes from the server-side BM-007 Better Auth result. Actor
 * and tenant are deliberately absent: PostgreSQL derives both authoritatively.
 */
export interface EvidenceUploadContextInput {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly evidenceId: string;
}

export interface CommitEvidenceContentInput extends EvidenceActorContext {
  readonly evidenceId: string;
  readonly expectedEvidenceVersion: number;
  readonly objectVersion: number;
  readonly actualMediaType: "application/pdf" | "image/jpeg" | "image/png" | "text/csv";
  readonly actualByteSize: number;
  readonly actualChecksumSha256: string;
  readonly storageProvider: string;
  readonly storageKey: string;
  readonly providerObjectVersion?: string;
  readonly idempotencyKey: string;
}

export interface EvidenceMutationResult {
  readonly evidence_id: string;
  readonly evidence_version: number;
  readonly status: "quarantined" | "rejected";
  readonly audit_id: string;
  readonly outbox_event_id: string;
}

export interface EvidenceCommitResult extends EvidenceMutationResult {
  readonly object_version: number;
  readonly operation_id: string;
}

export type EvidenceOperation = {
  readonly operation_id: string;
  readonly state: "queued" | "running" | "succeeded" | "needs_attention" | "failed";
  readonly result: null | { readonly resource_type: "evidence"; readonly resource_id: string };
  readonly error_code: string | null;
  readonly updated_at: string;
};

export interface EvidenceReconciliationMarkerInput extends EvidenceActorContext {
  readonly evidenceId: string;
  readonly objectVersion: number;
  readonly storageProvider: string;
  readonly storageKey: string;
  readonly observedByteSize: number;
  readonly observedChecksumSha256: string;
  readonly providerObjectVersion?: string;
  readonly idempotencyKey: string;
}

export interface EvidenceReconciliationMarkerResult {
  readonly marker_id: string;
  readonly evidence_id: string;
  readonly object_version: number;
}

export interface EvidenceReconciliationProjection extends EvidenceReconciliationMarkerResult {
  readonly storage_provider: string;
  readonly storage_key: string;
  readonly observed_byte_size: number;
  readonly observed_checksum_sha256: string;
  readonly provider_object_version: string | null;
  readonly disposition: "unlinked_private_object" | "linked" | "identity_conflict";
  readonly recorded_at: string;
}

function assertPositiveInteger(value: number, label: string, maximum = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`${label} must be a positive safe integer no greater than ${maximum}.`);
  }
}

function assertSha256(value: string, label: string): void {
  if (!sha256Pattern.test(value)) throw new TypeError(`${label} must be a lower-case SHA-256 digest.`);
}

function transactionContext(input: EvidenceActorContext): EvidenceActorContext {
  return {
    tenantId: input.tenantId,
    actorId: input.actorId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId })
  };
}

async function selectJson<T>(
  client: TenantClient,
  sql: string,
  values: readonly unknown[]
): Promise<T> {
  const result = await client.query<{ result: T }>(sql, [...values]);
  const row = result.rows[0]?.result;
  if (row === undefined) throw new Error("Evidence command returned no result.");
  return row;
}

export async function startEvidenceIntake(
  pool: DatabasePool,
  input: StartEvidenceIntakeInput
): Promise<EvidenceIntakeResult> {
  assertPositiveInteger(input.declaredByteSize, "Declared byte size", 20 * 1024 * 1024);
  assertSha256(input.declaredChecksumSha256, "Declared checksum");
  return withPolicyTransaction(pool, transactionContext(input), (client) => selectJson(
    client,
    "SELECT bm.start_evidence_intake($1, $2, $3, $4, $5, $6, $7) AS result",
    [input.locationId, input.originalFilename, input.declaredMediaType, input.declaredByteSize,
      input.declaredChecksumSha256, input.purpose, input.idempotencyKey]
  ));
}

/**
 * Returns null for missing, foreign-tenant, unauthorized, or ineligible
 * evidence. Database/transaction failures are propagated to the caller.
 */
export async function getEvidenceUploadContext(
  pool: DatabasePool,
  input: EvidenceUploadContextInput
): Promise<EvidenceUploadContext | null> {
  return withApplicationTransaction(pool, (client) => selectJson(
    client,
    "SELECT bm.get_evidence_upload_context($1,$2,$3) AS result",
    [input.sessionId, input.supportGrantId ?? null, input.evidenceId]
  ));
}

export async function commitEvidenceContent(
  pool: DatabasePool,
  input: CommitEvidenceContentInput
): Promise<EvidenceCommitResult> {
  assertPositiveInteger(input.expectedEvidenceVersion, "Expected evidence version");
  assertPositiveInteger(input.objectVersion, "Object version");
  assertPositiveInteger(input.actualByteSize, "Actual byte size", 20 * 1024 * 1024);
  assertSha256(input.actualChecksumSha256, "Actual checksum");
  return withPolicyTransaction(pool, transactionContext(input), (client) => selectJson(
    client,
    "SELECT bm.commit_evidence_content($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result",
    [input.evidenceId, input.expectedEvidenceVersion, input.objectVersion,
      input.actualMediaType, input.actualByteSize, input.actualChecksumSha256,
      input.storageProvider, input.storageKey, input.providerObjectVersion ?? null,
      input.idempotencyKey]
  ));
}

async function transitionEvidenceContent(
  pool: DatabasePool,
  input: EvidenceActorContext & {
    readonly evidenceId: string;
    readonly expectedEvidenceVersion: number;
    readonly reasonCode: string;
    readonly idempotencyKey: string;
  },
  command: "quarantine" | "reject"
): Promise<EvidenceMutationResult> {
  assertPositiveInteger(input.expectedEvidenceVersion, "Expected evidence version");
  return withPolicyTransaction(pool, transactionContext(input), (client) => selectJson(
    client,
    `SELECT bm.${command}_evidence_content($1,$2,$3,$4) AS result`,
    [input.evidenceId, input.expectedEvidenceVersion, input.reasonCode, input.idempotencyKey]
  ));
}

export function quarantineEvidenceContent(
  pool: DatabasePool,
  input: EvidenceActorContext & {
    readonly evidenceId: string;
    readonly expectedEvidenceVersion: number;
    readonly reasonCode: "INTEGRITY_RECHECK_REQUIRED" | "MANUAL_REVIEW_REQUIRED";
    readonly idempotencyKey: string;
  }
): Promise<EvidenceMutationResult> {
  return transitionEvidenceContent(pool, input, "quarantine");
}

export function rejectEvidenceContent(
  pool: DatabasePool,
  input: EvidenceActorContext & {
    readonly evidenceId: string;
    readonly expectedEvidenceVersion: number;
    readonly reasonCode: "MALFORMED_CONTENT" | "UNSUPPORTED_CONTENT" | "SECURITY_POLICY";
    readonly idempotencyKey: string;
  }
): Promise<EvidenceMutationResult> {
  return transitionEvidenceContent(pool, input, "reject");
}

export async function findEvidenceDuplicateCandidates(
  pool: DatabasePool,
  input: EvidenceActorContext & {
    readonly locationId: string;
    readonly checksumSha256: string;
    readonly byteSize: number;
  }
): Promise<readonly { readonly evidence_id: string; readonly object_version: number }[]> {
  assertPositiveInteger(input.byteSize, "Byte size", 20 * 1024 * 1024);
  assertSha256(input.checksumSha256, "Checksum");
  return withPolicyTransaction(pool, transactionContext(input), (client) => selectJson(
    client,
    "SELECT bm.find_evidence_duplicate_candidates($1,$2,$3) AS result",
    [input.locationId, input.checksumSha256, input.byteSize]
  ));
}

export async function getEvidenceOperation(
  pool: DatabasePool,
  input: EvidenceActorContext & { readonly operationId: string }
): Promise<EvidenceOperation | null> {
  return withPolicyTransaction(pool, transactionContext(input), (client) => selectJson(
    client,
    "SELECT bm.get_evidence_operation($1) AS result",
    [input.operationId]
  ));
}

export async function recordEvidenceReconciliationMarker(
  pool: DatabasePool,
  input: EvidenceReconciliationMarkerInput
): Promise<EvidenceReconciliationMarkerResult> {
  assertPositiveInteger(input.objectVersion, "Object version");
  assertPositiveInteger(input.observedByteSize, "Observed byte size", 20 * 1024 * 1024);
  assertSha256(input.observedChecksumSha256, "Observed checksum");
  return withPolicyTransaction(pool, transactionContext(input), (client) => selectJson(
    client,
    "SELECT bm.record_evidence_reconciliation_marker($1,$2,$3,$4,$5,$6,$7,$8) AS result",
    [input.evidenceId, input.objectVersion, input.storageProvider, input.storageKey,
      input.observedByteSize, input.observedChecksumSha256,
      input.providerObjectVersion ?? null, input.idempotencyKey]
  ));
}

export async function listEvidenceReconciliationMarkers(
  pool: DatabasePool,
  input: EvidenceActorContext & { readonly evidenceId: string }
): Promise<readonly EvidenceReconciliationProjection[] | null> {
  return withPolicyTransaction(pool, transactionContext(input), (client) => selectJson(
    client,
    "SELECT bm.list_evidence_reconciliation_markers($1) AS result",
    [input.evidenceId]
  ));
}
