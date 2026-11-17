import {
  commitEvidenceContent,
  commitEntryPhotoContent,
  commitPersonalEntryEvidenceContent,
  getEntryPhotoContentReplay,
  getEntryPhotoUploadContext,
  recordEntryPhotoReconciliationMarker,
  getEvidenceContentReplay,
  getEvidenceUploadContext,
  getMyReportContentReplay,
  getPersonalEntryEvidenceContentReplay,
  getPersonalEntryEvidenceUploadContext,
  recordEvidenceReconciliationMarker,
  recordPersonalEntryEvidenceReconciliationMarker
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
  evidenceReconciliationKey,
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
  let uploadContext;
  let personal = false;
  let draft = false;
  try {
    // A Safe Drop / Payout photo is checked during this request and ready at once (migration 125). Look for it
    // first: an owner or manager may also upload ordinary evidence, and taking that path sent their photos through
    // the background check queue, so they waited seconds for every photo (owner, 17 Nov 2026).
    if (current.policy.supportGrantId === undefined) {
      uploadContext = await getEntryPhotoUploadContext(policyPool(), {
        sessionId: current.session.session.id, evidenceId
      });
      draft = uploadContext !== null;
    }
    if (!draft) {
      uploadContext = await getEvidenceUploadContext(policyPool(), {
        sessionId: current.session.session.id,
        ...(current.policy.supportGrantId === undefined ? {} : {
          supportGrantId: current.policy.supportGrantId
        }),
        evidenceId
      });
    }
    if ((uploadContext ?? null) === null && current.policy.supportGrantId === undefined) {
      uploadContext = await getPersonalEntryEvidenceUploadContext(policyPool(), {
        sessionId: current.session.session.id, evidenceId
      });
      personal = uploadContext !== null;
    }
    if (uploadContext === null || uploadContext === undefined) {
      return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
    }
  } catch {
    return evidenceError("UNAVAILABLE", 503, "Evidence upload authorization is temporarily unavailable.");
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
    // An employee's own report upload keeps its stored result in rows they cannot read directly.
    const employeeReport = !personal && !draft && current.policy.membership?.role === "employee" &&
      current.policy.supportGrantId === undefined;
    replay = draft
      ? await getEntryPhotoContentReplay(policyPool(), {
        sessionId: current.session.session.id, evidenceId, idempotencyKey
      })
      : personal
      ? await getPersonalEntryEvidenceContentReplay(policyPool(), {
        sessionId: current.session.session.id, evidenceId, idempotencyKey
      })
      : employeeReport
        ? await getMyReportContentReplay(policyPool(), {
          sessionId: current.session.session.id, evidenceId, idempotencyKey
        })
        : await getEvidenceContentReplay(policyPool(), { ...actor, evidenceId, idempotencyKey });
  } catch (error) {
    return evidenceDatabaseError(error, "Evidence upload replay status is temporarily unavailable.");
  }
  if (replay.status === "conflict") {
    return evidenceError("IDEMPOTENCY_CONFLICT", 409, "The idempotency key conflicts with another request.");
  }

  let objectVersion: number;
  let expectedEvidenceVersion: number;
  if (replay.status === "replay") {
    if (uploadContext.currentObjectVersion !== replay.objectVersion ||
        uploadContext.nextObjectVersion !== null) {
      return evidenceError("STATE_CONFLICT", 409, "Stored evidence identity is not current.");
    }
    objectVersion = replay.objectVersion;
    expectedEvidenceVersion = replay.expectedEvidenceVersion;
  } else {
    if (uploadContext.currentObjectVersion !== null || uploadContext.nextObjectVersion === null) {
      return evidenceError("STATE_CONFLICT", 409, "The immutable evidence original already exists.");
    }
    objectVersion = uploadContext.nextObjectVersion;
    expectedEvidenceVersion = uploadContext.metadataVersion;
  }
  const key = buildPrivateEvidenceObjectKey({
    tenantId: current.policy.tenantId, evidenceId, objectVersion
  });
  if (replay.status === "replay" &&
      (replay.storageProvider !== "local-private" || replay.storageKey !== key)) {
    return evidenceError("STATE_CONFLICT", 409, "Stored evidence identity is not canonical.");
  }

  const inspector = new EvidenceContentInspector({
    filename: uploadContext.originalFilename,
    mediaType: uploadContext.declaredMediaType,
    byteSize: uploadContext.declaredByteSize,
    sha256: uploadContext.declaredChecksumSha256,
    purpose: uploadContext.purpose
  }, { decodePixels: !draft });
  let stored;
  let inspection;
  try {
    stored = await privateEvidenceStorage().put({
      tenantId: current.policy.tenantId, evidenceId, objectVersion, key,
      mediaType: uploadContext.declaredMediaType,
      expectedByteSize: BigInt(uploadContext.declaredByteSize),
      expectedSha256: uploadContext.declaredChecksumSha256,
      body: inspector.inspect(request.body)
    });
    inspection = await inspector.finalize();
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
    const content = {
      evidenceId, expectedEvidenceVersion, objectVersion,
      actualMediaType: inspection.actualMediaType,
      actualByteSize: Number(inspection.byteSize),
      actualChecksumSha256: inspection.sha256,
      storageProvider: stored.provider, storageKey: stored.key,
      ...(stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: stored.providerObjectVersion
      }),
      idempotencyKey
    };
    const committed = draft
      ? await commitEntryPhotoContent(policyPool(), {
        sessionId: current.session.session.id, ...content
      })
      : personal
      ? await commitPersonalEntryEvidenceContent(policyPool(), {
        sessionId: current.session.session.id, ...content
      })
      : await commitEvidenceContent(policyPool(), { ...actor, ...content });
    if (draft) {
      // Safe Drop and Payout photos are checked during this request and ready at once (migration 125).
      return Response.json({
        operation_id: committed.operation_id,
        state: "ready",
        status: committed.status,
        request_id: randomUUID()
      }, { status: 200, headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
    }
    // PNC receipt photos are checked during this request too (migration 152); everything else is queued.
    const clean = (committed as { status?: unknown }).status === "clean";
    return Response.json({
      operation_id: committed.operation_id,
      state: clean ? "ready" : "queued",
      ...(clean ? { status: "clean" } : {}),
      request_id: randomUUID()
    }, {
      status: clean ? 200 : 202,
      headers: { "cache-control": "no-store, private", pragma: "no-cache" }
    });
  } catch (error) {
    // Publication is immutable and private. If the DB outcome is failed or
    // unknown, retain the object and best-effort record Foundation-owned
    // reconciliation identity. A later identical retry can converge safely.
    const marker = {
      evidenceId, objectVersion,
      storageProvider: stored.provider, storageKey: stored.key,
      observedByteSize: Number(stored.byteSize), observedChecksumSha256: stored.sha256,
      ...(stored.providerObjectVersion === undefined ? {} : {
        providerObjectVersion: stored.providerObjectVersion
      }),
      idempotencyKey: evidenceReconciliationKey(idempotencyKey, objectVersion)
    };
    if (draft) {
      await recordEntryPhotoReconciliationMarker(policyPool(), {
        sessionId: current.session.session.id, ...marker
      }).catch(() => undefined);
    } else if (personal) {
      await recordPersonalEntryEvidenceReconciliationMarker(policyPool(), {
        sessionId: current.session.session.id, ...marker
      }).catch(() => undefined);
    } else {
      await recordEvidenceReconciliationMarker(policyPool(), {
        ...actor, ...marker
      }).catch(() => undefined);
    }
    return evidenceDatabaseError(error, "Evidence storage succeeded, but the database outcome is unavailable.");
  }
}
