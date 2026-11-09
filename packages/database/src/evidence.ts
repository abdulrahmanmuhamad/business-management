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
  readonly status: "quarantined" | "rejected" | "clean";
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

export interface AuthorizedEvidenceRecord {
  readonly id: string;
  readonly version: number;
  readonly locationId: string;
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly status: "awaiting_content" | "quarantined" | "clean" | "rejected";
  readonly sensitivity: "operational" | "payroll" | "mixed" | "unknown";
  readonly sourceKind: "manual_upload" | "authorized_connector";
  readonly purpose: "entry_attachment" | "pos_report" | "pnc_report";
  readonly objectVersion: number | null;
  readonly filename: string | null;
  readonly mediaType: string | null;
  readonly byteSize: string | null;
  readonly sha256: string | null;
  readonly storageProvider: string | null;
  readonly storageKey: string | null;
  readonly providerObjectVersion: string | null;
  readonly declaredFilename: string | null;
  readonly declaredMediaType: "application/pdf" | "image/jpeg" | "image/png" | "text/csv" | null;
  readonly declaredByteSize: number | null;
  readonly declaredSha256: string | null;
}

export type EvidenceContentReplay =
  | { readonly status: "none" }
  | { readonly status: "conflict" }
  | {
    readonly status: "replay";
    readonly expectedEvidenceVersion: number;
    readonly objectVersion: number;
    readonly actualMediaType: "application/pdf" | "image/jpeg" | "image/png" | "text/csv";
    readonly actualByteSize: number;
    readonly actualChecksumSha256: string;
    readonly storageProvider: string;
    readonly storageKey: string;
    readonly providerObjectVersion: string | null;
  };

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

/**
 * Current RLS-authorized evidence projection for application metadata, content,
 * and download handling. Private provider identity stays inside the server.
 */
export async function getAuthorizedEvidenceRecord(
  pool: DatabasePool,
  input: EvidenceActorContext & { readonly evidenceId: string }
): Promise<AuthorizedEvidenceRecord | null> {
  return withPolicyTransaction(pool, transactionContext(input), async (client) => {
    const result = await client.query<{
      id: string; version: number; location_id: string | null; created_by_actor_id: string;
      created_at: Date; status: AuthorizedEvidenceRecord["status"];
      sensitivity: AuthorizedEvidenceRecord["sensitivity"];
      source_kind: AuthorizedEvidenceRecord["sourceKind"]; object_version: number | null;
      purpose: AuthorizedEvidenceRecord["purpose"];
      original_filename: string | null; media_type: string | null; byte_size: string | null;
      checksum_sha256: string | null; storage_provider: string | null; storage_key: string | null;
      provider_object_version: string | null; declared_filename: string | null;
      declared_media_type: AuthorizedEvidenceRecord["declaredMediaType"];
      declared_byte_size: string | null; declared_checksum_sha256: string | null;
    }>(
      `SELECT evidence.id, evidence.version, evidence.location_id,
              evidence.created_by_actor_id, evidence.created_at, evidence.status,
              evidence.sensitivity, evidence.source_kind, evidence.purpose,
              object.object_version, object.original_filename, object.media_type,
              object.byte_size::text, object.checksum_sha256, object.storage_provider,
              object.storage_key, object.provider_object_version,
              declaration.original_filename AS declared_filename,
              declaration.declared_media_type,
              declaration.declared_byte_size::text,
              declaration.declared_checksum_sha256
         FROM bm.evidence_objects AS evidence
         LEFT JOIN bm.evidence_intake_declarations AS declaration
           ON declaration.tenant_id = evidence.tenant_id
          AND declaration.evidence_id = evidence.id
         LEFT JOIN bm.evidence_object_versions AS object
           ON object.tenant_id = evidence.tenant_id
          AND object.evidence_id = evidence.id
          AND object.object_version = evidence.current_object_version
        WHERE evidence.id = $1`,
      [input.evidenceId]
    );
    const row = result.rows[0];
    if (row === undefined || row.location_id === null) return null;
    const declaredByteSize = row.declared_byte_size === null ? null : Number(row.declared_byte_size);
    if (declaredByteSize !== null && !Number.isSafeInteger(declaredByteSize)) {
      throw new Error("Evidence declaration size is invalid.");
    }
    return {
      id: row.id, version: row.version, locationId: row.location_id,
      createdBy: row.created_by_actor_id, createdAt: row.created_at,
      status: row.status, sensitivity: row.sensitivity, sourceKind: row.source_kind,
      purpose: row.purpose,
      objectVersion: row.object_version, filename: row.original_filename,
      mediaType: row.media_type, byteSize: row.byte_size, sha256: row.checksum_sha256,
      storageProvider: row.storage_provider, storageKey: row.storage_key,
      providerObjectVersion: row.provider_object_version,
      declaredFilename: row.declared_filename, declaredMediaType: row.declared_media_type,
      declaredByteSize, declaredSha256: row.declared_checksum_sha256
    };
  });
}

/**
 * Resolves a completed content command so an HTTP replay can reproduce the
 * exact Foundation command body even after verification advanced metadata.
 * A key already occupied by another request is reported without exposing it.
 */
export async function getEvidenceContentReplay(
  pool: DatabasePool,
  input: EvidenceActorContext & { readonly evidenceId: string; readonly idempotencyKey: string }
): Promise<EvidenceContentReplay> {
  return withPolicyTransaction(pool, transactionContext(input), async (client) => {
    const result = await client.query<{
      status: string; response: unknown; object_version: number | null; media_type: string | null;
      byte_size: string | null; checksum_sha256: string | null; storage_provider: string | null;
      storage_key: string | null; provider_object_version: string | null;
    }>(
      `SELECT command.status, command.response, object.object_version, object.media_type,
              object.byte_size::text, object.checksum_sha256, object.storage_provider,
              object.storage_key, object.provider_object_version
         FROM bm.idempotency_records AS command
         LEFT JOIN bm.evidence_object_versions AS object
           ON object.tenant_id = command.tenant_id
          AND object.evidence_id = CASE
                WHEN jsonb_typeof(command.response -> 'evidence_id') = 'string'
                THEN (command.response ->> 'evidence_id')::uuid ELSE NULL END
          AND object.object_version = CASE
                WHEN jsonb_typeof(command.response -> 'object_version') = 'number'
                THEN (command.response ->> 'object_version')::integer ELSE NULL END
        WHERE command.actor_id = bm.current_actor_id()
          AND command.operation = 'evidence.commit_content'
          AND command.idempotency_key = $1`,
      [input.idempotencyKey]
    );
    const row = result.rows[0];
    if (row === undefined) return { status: "none" };
    if (row.status !== "completed" || row.response === null || typeof row.response !== "object" ||
        Array.isArray(row.response)) return { status: "conflict" };
    const response = row.response as Record<string, unknown>;
    if (response.evidence_id !== input.evidenceId || !Number.isSafeInteger(response.evidence_version) ||
        !Number.isSafeInteger(response.object_version) || row.object_version !== response.object_version ||
        typeof row.media_type !== "string" || ![
          "application/pdf", "image/jpeg", "image/png", "text/csv"
        ].includes(row.media_type) || row.byte_size === null || row.checksum_sha256 === null ||
        row.storage_provider === null || row.storage_key === null) return { status: "conflict" };
    const actualByteSize = Number(row.byte_size);
    const evidenceVersion = Number(response.evidence_version);
    if (!Number.isSafeInteger(actualByteSize) || evidenceVersion < 2) return { status: "conflict" };
    return {
      status: "replay", expectedEvidenceVersion: evidenceVersion - 1,
      objectVersion: Number(response.object_version),
      actualMediaType: row.media_type as Exclude<AuthorizedEvidenceRecord["declaredMediaType"], null>,
      actualByteSize, actualChecksumSha256: row.checksum_sha256,
      storageProvider: row.storage_provider, storageKey: row.storage_key,
      providerObjectVersion: row.provider_object_version
    };
  });
}
