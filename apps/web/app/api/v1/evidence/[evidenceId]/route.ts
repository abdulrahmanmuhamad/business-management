import { uuidString } from "../../../../../lib/api-security";
import { authenticatedContext } from "../../../../../lib/server-context";
import {
  EvidenceFoundationBlockedError,
  evidenceError,
  loadAuthorizedEvidenceRecord
} from "../_shared";

export async function GET(_request: Request, context: { params: Promise<{ evidenceId: string }> }) {
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { evidenceId } = await context.params;
  if (uuidString(evidenceId) === null || current.policy.tenantId === undefined) {
    return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
  }
  try {
    const record = await loadAuthorizedEvidenceRecord(current, evidenceId);
    if (record === undefined) return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
    if (record.objectVersion === null || record.sha256 === null || record.mediaType === null ||
        record.byteSize === null) {
      return evidenceError("STATE_CONFLICT", 409, "Evidence content is not yet available.");
    }
    return Response.json({
      id: record.id,
      version: record.version,
      location_id: record.locationId,
      created_by: record.createdBy,
      created_at: record.createdAt.toISOString(),
      sha256: record.sha256,
      media_type: record.mediaType,
      byte_size: Number(record.byteSize),
      status: record.status,
      sensitivity: record.sensitivity,
      source_kind: record.sourceKind
    }, { headers: { "cache-control": "no-store, private", pragma: "no-cache" } });
  } catch (error) {
    if (error instanceof EvidenceFoundationBlockedError) {
      return evidenceError("UNAVAILABLE", 503, "Scoped support evidence access requires a Foundation command.");
    }
    return evidenceError("UNAVAILABLE", 503, "Evidence metadata is temporarily unavailable.");
  }
}
