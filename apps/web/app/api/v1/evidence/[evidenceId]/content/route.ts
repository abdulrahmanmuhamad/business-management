import {
  commitEvidenceContent,
  getEvidenceContentReplay,
  recordEvidenceReconciliationMarker
} from "@bm/database";
import {
  buildPrivateEvidenceObjectKey,
  EvidenceContentError,
  EvidenceContentInspector,
  PrivateObjectConflictError,
  PrivateObjectIntegrityError
} from "@bm/integrations";
import { randomUUID } from "node:crypto";
import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext, policyPool } from "../../../../../../lib/server-context";
import {
  evidenceDatabaseError,
  evidenceError,
  evidenceIdempotencyKey,
  evidenceLocationActionAllowed,
  evidenceReconciliationKey,
  loadAuthorizedEvidenceRecord,
  privateEvidenceStorage
} from "../../_shared";

export const runtime = "nodejs";

export async function PUT(request: Request, context: { params: Promise<{ evidenceId: string }> }) {
  if (!requireSameOrigin(request)) return evidenceError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { evidenceId } = await context.params;
  if (uuidString(evidenceId) === null || current.policy.tenantId === undefined) {
    return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
  }
  const idempotencyKey = evidenceIdempotencyKey(request);
  if (idempotencyKey === null || request.headers.get("content-type") !== "application/octet-stream" ||
      request.body === null) {
    return evidenceError("INVALID_REQUEST", 400, "A valid idempotency key and binary content type are required.");
  }
  let record;
  try {
    record = await loadAuthorizedEvidenceRecord(current, evidenceId);
    if (record === undefined || !evidenceLocationActionAllowed(current.policy, record.locationId, "create")) {
      return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
    }
  } catch {
    return evidenceError("UNAVAILABLE", 503, "Evidence upload authorization is temporarily unavailable.");
  }
  if (record.declaredFilename === null || record.declaredMediaType === null ||
      record.declaredByteSize === null || record.declaredSha256 === null) {
    return evidenceError("STATE_CONFLICT", 409, "Evidence has no immutable intake declaration.");
  }

  const actor = {
    tenantId: current.policy.tenantId,
    actorId: current.session.user.id,
    ...(current.policy.supportGrantId === undefined ? {} : {
      supportGrantId: current.policy.supportGrantId
    })
  };
  let replay;
  try {
    replay = await getEvidenceContentReplay(policyPool(), { ...actor, evidenceId, idempotencyKey });
  } catch (error) {
    return evidenceDatabaseError(error, "Evidence upload replay status is temporarily unavailable.");
  }
  if (replay.status === "conflict") {
    return evidenceError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
  }
  if (replay.status === "none" && record.objectVersion !== null) {
    return evidenceError("STATE_CONFLICT", 409, "The immutable evidence original already exists.");
  }

  const objectVersion = replay.status === "replay"
    ? replay.objectVersion : 1;
  const expectedEvidenceVersion = replay.status === "replay"
    ? replay.expectedEvidenceVersion : record.version;
  const key = buildPrivateEvidenceObjectKey({
    tenantId: current.policy.tenantId, evidenceId, objectVersion
  });
  if (replay.status === "replay" &&
      (replay.storageProvider !== "local-private" || replay.storageKey !== key)) {
    return evidenceError("STATE_CONFLICT", 409, "Stored evidence identity is not canonical.");
  }

  const inspector = new EvidenceContentInspector({
    filename: record.declaredFilename,
    mediaType: record.declaredMediaType,
    byteSize: record.declaredByteSize,
    sha256: record.declaredSha256,
    purpose: record.purpose
  });
  let stored;
  let inspection;
  try {
    stored = await privateEvidenceStorage().put({
      tenantId: current.policy.tenantId, evidenceId, objectVersion, key,
      mediaType: record.declaredMediaType,
      expectedByteSize: BigInt(record.declaredByteSize),
      expectedSha256: record.declaredSha256,
      body: inspector.inspect(request.body)
    });
    inspection = inspector.finalize();
  } catch (error) {
    if (error instanceof PrivateObjectConflictError) {
      return evidenceError("STATE_CONFLICT", 409, "Immutable evidence content conflicts with stored bytes.");
    }
    if (error instanceof EvidenceContentError || error instanceof PrivateObjectIntegrityError) {
      if (replay.status === "replay") {
        return evidenceError("IDEMPOTENCY_CONFLICT", 409, "The replayed file differs from the original request.");
      }
      return evidenceError("INVALID_FIELDS", 422, "Evidence content is malformed, unsupported, or differs from its declaration.");
    }
    return evidenceError("UNAVAILABLE", 503, "Private evidence storage is temporarily unavailable.");
  }

  if (replay.status === "replay" &&
      (inspection.actualMediaType !== replay.actualMediaType ||
       Number(inspection.byteSize) !== replay.actualByteSize || inspection.sha256 !== replay.actualChecksumSha256 ||
       stored.providerObjectVersion !== (replay.providerObjectVersion ?? undefined))) {
    return evidenceError("IDEMPOTENCY_CONFLICT", 409, "The replayed file differs from the original request.");
  }

  try {
    const committed = await commitEvidenceContent(policyPool(), {
      ...actor, evidenceId, expectedEvidenceVersion, objectVersion,
      actualMediaType: inspection.actualMediaType,
      actualByteSize: Number(inspection.byteSize),
      actualChecksumSha256: inspection.sha256,
      storageProvider: stored.provider, storageKey: stored.key,
      ...(stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: stored.providerObjectVersion
      }),
      idempotencyKey
    });
    return Response.json({
      operation_id: committed.operation_id,
      state: "queued",
      request_id: randomUUID()
    }, {
      status: 202,
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    // Publication is immutable and private. If the DB outcome is failed or
    // unknown, retain the object and best-effort record Foundation-owned
    // reconciliation identity. A later identical retry can converge safely.
    await recordEvidenceReconciliationMarker(policyPool(), {
      ...actor, evidenceId, objectVersion,
      storageProvider: stored.provider, storageKey: stored.key,
      observedByteSize: Number(stored.byteSize), observedChecksumSha256: stored.sha256,
      ...(stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: stored.providerObjectVersion
      }),
      idempotencyKey: evidenceReconciliationKey(idempotencyKey, objectVersion)
    }).catch(() => undefined);
    return evidenceDatabaseError(error, "Evidence storage succeeded, but the database outcome is unavailable.");
  }
}
