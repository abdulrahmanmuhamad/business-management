import { randomUUID } from "node:crypto";
import {
  resolvePolicyContext,
  withEvidenceActorTransaction,
  type AuthenticatedPolicyContext
} from "@bm/database";
import { createLocalPrivateObjectStorage, type PrivateObjectStorage } from "@bm/integrations";
import {
  contentDisposition,
  evidenceIdempotencyKey,
  evidenceLocationActionAllowed,
  evidenceSensitivityAllowed,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
} from "../../../../lib/evidence-security";
import { policyPool } from "../../../../lib/server-context";

export {
  contentDisposition,
  evidenceIdempotencyKey,
  evidenceLocationActionAllowed,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
};

export interface EvidenceRecord {
  readonly id: string;
  readonly version: number;
  readonly locationId: string;
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly status: "awaiting_content" | "quarantined" | "clean" | "rejected";
  readonly sensitivity: "operational" | "payroll" | "mixed" | "unknown";
  readonly sourceKind: "manual_upload" | "authorized_connector";
  readonly objectVersion: number | null;
  readonly filename: string | null;
  readonly mediaType: string | null;
  readonly byteSize: string | null;
  readonly sha256: string | null;
  readonly storageProvider: string | null;
  readonly storageKey: string | null;
  readonly providerObjectVersion: string | null;
}

type CurrentContext = {
  readonly session: { readonly user: { readonly id: string } };
  readonly policy: AuthenticatedPolicyContext;
};

const globalEvidenceStorage = globalThis as typeof globalThis & {
  bmEvidenceStorage?: PrivateObjectStorage;
  bmEvidenceStorageRoot?: string;
};

export class EvidenceFoundationBlockedError extends Error {
  public constructor() {
    super("Foundation evidence command is not available.");
    this.name = "EvidenceFoundationBlockedError";
  }
}

export function evidenceError(
  code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
    "STATE_CONFLICT" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 503,
  message: string
): Response {
  return Response.json({ code, request_id: randomUUID(), message }, {
    status,
    headers: { "cache-control": "no-store, private" }
  });
}

export async function loadAuthorizedEvidenceRecord(
  current: CurrentContext,
  evidenceId: string
): Promise<EvidenceRecord | undefined> {
  const tenantId = current.policy.tenantId;
  if (tenantId === undefined) return undefined;
  // MG-02 migration 015 deliberately denies all support contexts at RLS. Do not
  // bypass that Foundation-owned policy with privileged or raw-owner access.
  if (current.policy.supportGrantId !== undefined) throw new EvidenceFoundationBlockedError();
  const record = await withEvidenceActorTransaction(
    policyPool(), current.session.user.id, tenantId, async (client) => {
      const result = await client.query<{
        id: string; version: number; location_id: string | null; created_by_actor_id: string;
        created_at: Date; status: EvidenceRecord["status"]; sensitivity: EvidenceRecord["sensitivity"];
        source_kind: EvidenceRecord["sourceKind"]; object_version: number | null;
        original_filename: string | null; media_type: string | null; byte_size: string | null;
        checksum_sha256: string | null; storage_provider: string | null; storage_key: string | null;
        provider_object_version: string | null;
      }>(
        `SELECT evidence.id, evidence.version, evidence.location_id,
                evidence.created_by_actor_id, evidence.created_at, evidence.status,
                evidence.sensitivity, evidence.source_kind,
                object.object_version, object.original_filename, object.media_type,
                object.byte_size::text, object.checksum_sha256, object.storage_provider,
                object.storage_key, object.provider_object_version
           FROM bm.evidence_objects AS evidence
           LEFT JOIN bm.evidence_object_versions AS object
             ON object.tenant_id = evidence.tenant_id
            AND object.evidence_id = evidence.id
            AND object.object_version = evidence.current_object_version
          WHERE evidence.id = $1`,
        [evidenceId]
      );
      const row = result.rows[0];
      if (row === undefined || row.location_id === null) return undefined;
      return {
        id: row.id, version: row.version, locationId: row.location_id,
        createdBy: row.created_by_actor_id, createdAt: row.created_at,
        status: row.status, sensitivity: row.sensitivity, sourceKind: row.source_kind,
        objectVersion: row.object_version, filename: row.original_filename,
        mediaType: row.media_type, byteSize: row.byte_size, sha256: row.checksum_sha256,
        storageProvider: row.storage_provider, storageKey: row.storage_key,
        providerObjectVersion: row.provider_object_version
      };
    }
  );
  if (record === undefined || !evidenceLocationActionAllowed(current.policy, record.locationId, "view") ||
      !evidenceSensitivityAllowed(current.policy, record.locationId, record.sensitivity)) return undefined;
  return record;
}

export async function refreshEvidencePolicyContext(current: CurrentContext): Promise<CurrentContext> {
  const tenantId = current.policy.tenantId;
  if (tenantId === undefined) throw new Error("Evidence tenant context is no longer available.");
  const policy = await resolvePolicyContext(policyPool(), current.session.user.id, {
    selectedTenantId: tenantId,
    ...(current.policy.supportGrantId === undefined ? {} : {
      supportGrantId: current.policy.supportGrantId
    })
  });
  return { session: current.session, policy };
}

export function privateEvidenceStorage(): PrivateObjectStorage {
  const configuredRoot = process.env.PRIVATE_OBJECT_STORAGE_ROOT;
  if (configuredRoot === undefined || configuredRoot.length === 0) {
    throw new Error("PRIVATE_OBJECT_STORAGE_ROOT is required for private evidence access.");
  }
  if (globalEvidenceStorage.bmEvidenceStorage === undefined ||
      globalEvidenceStorage.bmEvidenceStorageRoot !== configuredRoot) {
    globalEvidenceStorage.bmEvidenceStorage = createLocalPrivateObjectStorage(configuredRoot);
    globalEvidenceStorage.bmEvidenceStorageRoot = configuredRoot;
  }
  return globalEvidenceStorage.bmEvidenceStorage;
}
