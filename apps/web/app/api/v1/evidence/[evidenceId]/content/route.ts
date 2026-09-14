import { requireSameOrigin, uuidString } from "../../../../../../lib/api-security";
import { authenticatedContext } from "../../../../../../lib/server-context";
import {
  EvidenceFoundationBlockedError,
  evidenceError,
  evidenceIdempotencyKey,
  loadAuthorizedEvidenceRecord
} from "../../_shared";

export async function PUT(request: Request, context: { params: Promise<{ evidenceId: string }> }) {
  if (!requireSameOrigin(request)) return evidenceError("FORBIDDEN", 403, "Request origin is not authorized.");
  const current = await authenticatedContext();
  if (current === null) return evidenceError("UNAUTHENTICATED", 401, "Authentication is required.");
  const { evidenceId } = await context.params;
  if (uuidString(evidenceId) === null || current.policy.tenantId === undefined) {
    return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
  }
  if (evidenceIdempotencyKey(request) === null || request.headers.get("content-type") !== "application/octet-stream") {
    return evidenceError("INVALID_REQUEST", 400, "A valid idempotency key and binary content type are required.");
  }
  try {
    const record = await loadAuthorizedEvidenceRecord(current, evidenceId);
    if (record === undefined) return evidenceError("NOT_FOUND", 404, "Evidence was not found.");
  } catch (error) {
    if (error instanceof EvidenceFoundationBlockedError) {
      return evidenceError("UNAVAILABLE", 503, "Scoped support evidence access requires a Foundation command.");
    }
    return evidenceError("UNAVAILABLE", 503, "Evidence upload authorization is temporarily unavailable.");
  }
  // Do not consume or store bytes without the missing atomic Foundation
  // lifecycle/version command. That would create an untracked private orphan.
  return evidenceError("UNAVAILABLE", 503, "Evidence upload is unavailable until the Foundation transition command is merged.");
}
