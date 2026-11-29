import { createHash, randomUUID } from "node:crypto";
import {
  databaseErrorCode,
  getAuthorizedEvidenceRecord,
  getMyReportEvidenceRecord,
  getEntryPhotoRecord,
  getPersonalEntryEvidenceRecord,
  photoSensitivityAllows,
  resolvePolicyContext,
  type AuthorizedEvidenceRecord,
  type AuthenticatedPolicyContext
} from "@bm/database";
import { createLocalPrivateObjectStorage, type PrivateObjectStorage } from "@bm/integrations";
import {
  contentDisposition,
  evidenceIdempotencyKey,
  evidenceLocationActionAllowed,
  evidenceSensitivityAllowed,
  inlineViewable,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
} from "../../../../lib/evidence-security";
import { policyPool } from "../../../../lib/server-context";

export {
  contentDisposition,
  inlineViewable,
  evidenceIdempotencyKey,
  evidenceLocationActionAllowed,
  isEvidenceJsonRequest,
  readBoundedEvidenceJson
};

export type EvidenceRecord = AuthorizedEvidenceRecord;

type CurrentContext = {
  readonly session: { readonly user: { readonly id: string }; readonly session: { readonly id: string } };
  readonly policy: AuthenticatedPolicyContext;
};

const globalEvidenceStorage = globalThis as typeof globalThis & {
  bmEvidenceStorage?: PrivateObjectStorage;
  bmEvidenceStorageRoot?: string;
};

export function evidenceError(
  code: "INVALID_REQUEST" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" |
    "VERSION_CONFLICT" | "IDEMPOTENCY_CONFLICT" | "STATE_CONFLICT" |
    "INVALID_FIELDS" | "DISABLED_MODULE" | "RATE_LIMITED" | "UNAVAILABLE",
  status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503,
  message: string
): Response {
  return Response.json({ code, request_id: randomUUID(), message }, {
    status,
    headers: { "cache-control": "no-store, private" }
  });
}

export function evidenceDatabaseError(error: unknown, fallbackMessage: string): Response {
  switch (databaseErrorCode(error)) {
    case "P0002":
    case "42501":
      return evidenceError("NOT_FOUND", 404, "The requested evidence scope was not found.");
    case "23505":
      return evidenceError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
    case "40001":
      return evidenceError("VERSION_CONFLICT", 409, "Evidence changed concurrently.");
    case "55000":
      return evidenceError("STATE_CONFLICT", 409, "Evidence is not in the required state.");
    case "22023":
      return evidenceError("INVALID_FIELDS", 422, "Evidence content is invalid.");
    default:
      return evidenceError("UNAVAILABLE", 503, fallbackMessage);
  }
}

export function evidenceReconciliationKey(idempotencyKey: string, objectVersion: number): string {
  return `reconcile:${objectVersion}:${createHash("sha256").update(idempotencyKey).digest("hex")}`;
}

export async function loadAuthorizedEvidenceRecord(
  current: CurrentContext,
  evidenceId: string
): Promise<EvidenceRecord | undefined> {
  const record = await loadEvidenceRecordByPath(current, evidenceId);
  if (record === undefined) return undefined;
  // Post-#227 audit F01: the payroll and fuel cost/review rule applies whichever path found the photo (own entry,
  // uploader, report upload or the generic fallback). Downloads call this again before every chunk.
  return await photoSensitivityAllows(policyPool(), { sessionId: current.session.session.id, evidenceId }) ? record : undefined;
}

async function loadEvidenceRecordByPath(
  current: CurrentContext,
  evidenceId: string
): Promise<EvidenceRecord | undefined> {
  const tenantId = current.policy.tenantId;
  if (tenantId === undefined) return undefined;
  if (current.policy.supportGrantId === undefined) {
    const personal = await getPersonalEntryEvidenceRecord(policyPool(), {
      sessionId: current.session.session.id, evidenceId
    });
    if (personal !== null) return personal;
    // A photo the person uploaded themselves for a Safe Drop or Payout they were about to save.
    const photo = await getEntryPhotoRecord(policyPool(), {
      sessionId: current.session.session.id, evidenceId
    });
    if (photo !== null) return photo;
    // An employee can see the status of a report upload they started themselves, nothing else.
    if (current.policy.membership?.role === "employee") {
      const mine = await getMyReportEvidenceRecord(policyPool(), {
        sessionId: current.session.session.id, evidenceId
      });
      if (mine !== null) return mine;
    }
  }
  const record = await getAuthorizedEvidenceRecord(policyPool(), {
    tenantId, actorId: current.session.user.id, evidenceId,
    ...(current.policy.supportGrantId === undefined ? {} : {
      supportGrantId: current.policy.supportGrantId
    })
  });
  if (record !== null && evidenceLocationActionAllowed(current.policy, record.locationId, "view") &&
      evidenceSensitivityAllowed(current.policy, record.locationId, record.sensitivity)) return record;
  return undefined;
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
